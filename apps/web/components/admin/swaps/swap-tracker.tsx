'use client'

import { useEffect, useReducer, useState } from 'react'
import { toast } from 'sonner'
import {
  ChevronRight,
  CircleAlert,
  Clock,
  ExternalLink,
  RefreshCw,
  X,
  Zap
} from 'lucide-react'
import { useAuth } from '@/components/admin/auth-context'
import { EndpointError } from '@/components/admin/endpoint-error'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger
} from '@/components/ui/alert-dialog'
import { Button, buttonVariants } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { Spinner } from '@/components/ui/spinner'
import { ApiClientError } from '@/lib/client/api-client'
import { invalidateApiPath, useApi } from '@/lib/client/hooks/use-api'
import { useVisibleInterval } from '@/lib/client/hooks/use-visible-interval'
import { formatDateTime } from '@/lib/client/format'
import { cn } from '@/lib/utils'
import en from '@/lib/client/i18n/en'
import type { UnresolvedPayment } from '@/lib/client/nwc/unresolved-payments'
import { UnresolvedPaymentNotice } from '@/components/shared/unresolved-payment-notice'
import {
  BankAccountCard,
  ErrorMark,
  PROVIDER_NAMES,
  PendingMark,
  PhaseBadge,
  RailBadge,
  StepState,
  SuccessMark,
  formatSwapRate,
  railLabel,
  PROVIDER_ETA,
  formatPayin,
  formatSats,
  swapPhase,
  unpaidNote,
  type BankAccount,
  type Swap,
  type SwapPhase
} from './swap-shared'
import {
  isClosedUnchecked,
  isPaidButClosed
} from '@/lib/integrations/swap-provider'
import { BullReceipt } from './bull-receipt'
import { SwapStepDialog, type TimelineStep } from './swap-step-dialog'
import { INVOICE, WalletPicker, useSwapPayment } from './swap-pay'
import { SwapDeposit, isUsdtNetwork } from './onchain-pay'

/**
 * Updates arrive over SSE (`swaps:updated`, emitted whenever the server sees
 * the provider move). This slow poll is only the nudge that makes the server
 * ask the provider while someone is watching — the listener's reconcile tick
 * covers everyone else.
 */
const NUDGE_MS = 20_000
/** While a deposit is awaited: the server's per-swap throttle (10s). */
const DEPOSIT_NUDGE_MS = 10_000

const HEADLINE: Record<SwapPhase, string> = {
  awaiting: 'Waiting for your payment.',
  expired: 'Order expired.',
  canceled: 'Order canceled.',
  transferring: 'Sats sent. Pesos on the way.',
  completed: 'Pesos delivered.',
  failed: 'Transfer failed.'
}

const BODY: Record<SwapPhase, string> = {
  awaiting:
    'The order is created but its Lightning invoice has not been paid yet.',
  // On-chain `awaiting` copy lives in ONCHAIN_AWAITING.
  expired:
    'We saw no payment before this order expired. If you did pay it, contact the community admin with the order id below.',
  canceled:
    'You canceled this order and we saw no payment for it. If you did pay it, contact the community admin with the order id below.',
  transferring: 'The provider is wiring the pesos.',
  completed: 'The bank transfer was completed.',
  failed:
    'The provider reported a failure. Contact the community admin with the order id below.'
}

const PAID_BUT_CLOSED =
  'We saw your payment, but the provider has not confirmed the transfer. Contact the community admin with the order id below.'

const STILL_CHECKING =
  'The deadline passed and we are still checking whether a payment arrived. Do not pay this order now.'

const NOT_CHECKED =
  'We could not check whether this order was paid. If you did pay it, contact the community admin with the order id below.'

const DEPOSIT_AFTER_CLOSE =
  'This order is closed, but we saw a deposit for it. Contact the community admin with the order id below.'

/** The note under the headline: what we know, and what to do next. */
function bodyFor(swap: Swap, phase: SwapPhase): string {
  if (isPaidButClosed(swap)) return PAID_BUT_CLOSED
  if (phase === 'expired' || phase === 'canceled') {
    if (swap.status === 'PENDING') return STILL_CHECKING
    if (swap.payinTx) return DEPOSIT_AFTER_CLOSE
    if (isClosedUnchecked(swap)) return NOT_CHECKED
  }
  return BODY[phase]
}

const ONCHAIN_AWAITING =
  'The order is created. Send the deposit below before the deadline — the order moves on as soon as the provider sees the transaction.'

/**
 * Live status of one swap — a timeline that updates over SSE — with the
 * order details and a printable receipt.
 */
export function SwapTracker({
  swapId,
  onNew
}: {
  swapId: string
  onNew: () => void
}) {
  const {
    data: swap,
    refetch,
    error
  } = useApi<Swap>(`/api/wallet/swaps/${swapId}`)
  const [checking, setChecking] = useState(false)
  const [openStep, setOpenStep] = useState<TimelineStep | null>(null)
  const phase = swap ? swapPhase(swap) : null
  const paidButClosed = !!swap && isPaidButClosed(swap)
  // Bank logo, verified holder, CBU and alias — the swap only stores the
  // destination, so resolve it again (cached by useApi).
  const { data: account } = useApi<BankAccount>(
    swap ? `/api/wallet/alias/${encodeURIComponent(swap.destination)}` : null
  )
  // Includes an order that looks expired here but the server hasn't
  // confirmed yet — the next check lets it record EXPIRED.
  const live = swap?.status === 'PENDING'
  const awaitingDeposit =
    phase === 'awaiting' && !!swap && swap.network !== 'lightning'
  useVisibleInterval(
    refetch,
    awaitingDeposit ? DEPOSIT_NUDGE_MS : NUDGE_MS,
    live
  )

  // Flip an awaiting order to "expired" the moment its invoice lapses.
  const [, rerender] = useReducer((n: number) => n + 1, 0)
  const expiresAt = phase === 'awaiting' ? swap?.expiresAt : null
  useEffect(() => {
    if (!expiresAt) return
    const t = setTimeout(
      () => {
        rerender()
        void refetch()
      },
      Math.max(0, Date.parse(expiresAt) - Date.now()) + 1000
    )
    return () => clearTimeout(t)
  }, [expiresAt, refetch])

  // The detail GET asks the provider (throttled server-side to once per 10s).
  const checkStatus = async () => {
    setChecking(true)
    try {
      await refetch()
    } finally {
      setChecking(false)
    }
  }

  if (error && !swap) {
    // Only a 404 says that there is no such order.
    if (!(error instanceof ApiClientError && error.status === 404)) {
      return (
        <EndpointError
          error={error}
          label="Couldn’t load this swap"
          onRetry={() => void refetch()}
        />
      )
    }
    return (
      <Card>
        <div className="flex flex-col items-center gap-4 py-8 text-center">
          <span className="flex size-12 items-center justify-center rounded-full bg-danger/14 text-danger">
            <CircleAlert className="size-5" aria-hidden />
          </span>
          <p className="text-sm text-muted-foreground">Swap not found.</p>
          <Button onClick={onNew}>New swap</Button>
        </div>
      </Card>
    )
  }
  if (!swap || !phase) {
    return (
      <Card>
        {/* One pulse on the block: a single loading state. */}
        <div className="flex animate-pulse flex-col items-center gap-4 py-8">
          <Skeleton className="size-[76px] animate-none rounded-full" />
          <Skeleton className="h-6 w-56 animate-none" />
          <Skeleton className="h-11 w-40 animate-none" />
        </div>
      </Card>
    )
  }

  const paid = Boolean(swap.paidAt) || phase === 'completed'
  const timeline: {
    key: TimelineStep
    label: string
    detail?: string
    state: 'done' | 'active' | 'pending' | 'failed'
  }[] = [
    {
      key: 'order',
      label: 'Order created',
      detail: formatDateTime(swap.createdAt),
      state: 'done'
    },
    {
      key: 'payment',
      label:
        swap.network === 'lightning'
          ? 'Lightning payment'
          : `${railLabel(swap.network)} payment`,
      detail: swap.paidAt
        ? formatDateTime(swap.paidAt)
        : unpaidNote(swap, phase),
      state: paid
        ? 'done'
        : phase === 'expired' || phase === 'failed' || phase === 'canceled'
          ? 'failed'
          : 'active'
    },
    {
      key: 'transfer',
      label: `${PROVIDER_NAMES[swap.provider]} bank transfer`,
      detail:
        [
          swap.providerStatus,
          phase === 'transferring' &&
            !paidButClosed &&
            PROVIDER_ETA[swap.provider] &&
            `est. ${PROVIDER_ETA[swap.provider]}`
        ]
          .filter(Boolean)
          .join(' · ') || undefined,
      state:
        phase === 'completed'
          ? 'done'
          : phase === 'failed'
            ? 'failed'
            : phase === 'transferring'
              ? 'active'
              : 'pending'
    },
    {
      key: 'delivered',
      label: 'Pesos delivered',
      detail:
        phase === 'completed' ? formatDateTime(swap.updatedAt) : undefined,
      state: phase === 'completed' ? 'done' : 'pending'
    }
  ]

  return (
    <Card>
      {/* Two columns once the card itself is wide enough (container query —
          the admin sidebar makes viewport breakpoints unreliable). */}
      <div className="@container">
        <div className="flex flex-col gap-6 @3xl:grid @3xl:grid-cols-2 @3xl:gap-12">
          {/* Narrow: one column in `order`. Wide: status + details left;
              payment, timeline and actions right (the column wrappers stop
              being `contents`). */}
          <div className="contents @3xl:flex @3xl:min-w-0 @3xl:flex-col @3xl:gap-6">
            <div
              key={phase}
              className="order-1 flex animate-fade flex-col items-center text-center"
            >
              {phase === 'completed' ? (
                <SuccessMark />
              ) : phase === 'failed' ||
                phase === 'expired' ||
                phase === 'canceled' ? (
                <ErrorMark />
              ) : phase === 'transferring' ? (
                <PendingMark />
              ) : (
                <div className="swap-ring-pop flex size-[76px] items-center justify-center rounded-full bg-white/8 text-muted-foreground">
                  <Clock className="size-9" aria-hidden />
                </div>
              )}
              <h2 className="mt-5 text-balance text-2xl font-extrabold tracking-tight">
                {paidButClosed
                  ? 'Payment seen. The transfer needs review.'
                  : phase === 'transferring' && isUsdtNetwork(swap.network)
                    ? 'USDT received. Pesos on the way.'
                    : phase === 'awaiting' && swap.payinTx
                      ? 'Deposit seen. Waiting for the provider.'
                      : HEADLINE[phase]}
              </h2>
              <p className="mt-3 flex items-baseline gap-2">
                <span className="lw-balance text-5xl">
                  {swap.amountArs.toLocaleString('es-AR', {
                    maximumFractionDigits: 2
                  })}
                </span>
                <span className="text-lg text-muted-foreground">ARS</span>
              </p>
              {account ? (
                <div className="mt-6 w-full max-w-sm text-left">
                  <BankAccountCard
                    account={{
                      ...account,
                      // A CBU lookup has no alias; the order may have used one.
                      alias:
                        account.alias ??
                        (/^\d{22}$/.test(swap.destination)
                          ? null
                          : swap.destination)
                    }}
                  />
                </div>
              ) : (
                <p className="mt-2 text-sm text-muted-foreground">
                  to {swap.holderName ?? swap.destination}
                </p>
              )}
              {/* Awaiting: the note sits on the pay panel instead. */}
              {phase !== 'awaiting' && (
                <p className="mt-4 max-w-sm text-[13px] leading-relaxed text-muted-foreground">
                  {bodyFor(swap, phase)}
                  {phase === 'transferring' &&
                    !paidButClosed &&
                    (PROVIDER_ETA[swap.provider]
                      ? ` Estimated arrival: ${PROVIDER_ETA[swap.provider]}.`
                      : ' Bank transfers usually land within minutes.')}
                </p>
              )}
            </div>

            <dl className="lw-inset order-4 divide-y divide-white/7 rounded-2xl px-4 text-sm">
              <Row label="Status" value={<PhaseBadge phase={phase} />} />
              <Row label="Destination" value={swap.destination} mono />
              <Row label="You paid" value={formatPayin(swap)} />
              <Row
                label={swap.amountUsdt != null ? 'Rate' : 'Rate (sats/ARS)'}
                value={formatSwapRate(swap)}
              />
              <Row label="Provider" value={PROVIDER_NAMES[swap.provider]} />
              <Row
                label="Paid via"
                value={<RailBadge network={swap.network} />}
              />
              <Row label="Order" value={swap.id} mono />
            </dl>
          </div>

          <div className="contents @3xl:flex @3xl:min-w-0 @3xl:flex-col @3xl:gap-6">
            {/* Actions: top right when wide, top of the card when narrow. */}
            <div className="order-first empty:hidden">
              {live && (
                <div className="flex flex-wrap justify-end gap-2">
                  {live && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={checkStatus}
                      disabled={checking}
                    >
                      <RefreshCw className={cn(checking && 'animate-spin')} />
                      {checking ? 'Checking…' : 'Check status'}
                    </Button>
                  )}
                  {phase === 'awaiting' && !swap.payinTx && (
                    <CancelOrderButton
                      swapId={swap.id}
                      provider={PROVIDER_NAMES[swap.provider]}
                      onchain={swap.network !== 'lightning'}
                      refetch={refetch}
                    />
                  )}
                </div>
              )}
            </div>
            {phase === 'awaiting' ? (
              <div className="order-2">
                <PayPanel swap={swap} refetch={refetch} />
              </div>
            ) : (
              swap.bolt11 &&
              !paid && (
                <div className="order-2 empty:hidden">
                  <LightningPayPanel swap={swap} refetch={refetch} closed />
                </div>
              )
            )}
            {/* The stepper: done = success with a check, current = the tone
                with one quiet live dot, upcoming = an empty rim. */}
            <ol className="order-3 -mx-2">
              {timeline.map((t, i) => (
                <li key={t.label} className="relative flex pb-2 last:pb-0">
                  {i < timeline.length - 1 && (
                    <span
                      aria-hidden
                      className={cn(
                        'absolute -bottom-1.5 left-5 top-[38px] w-0.5 -translate-x-1/2 rounded-pill transition-colors duration-300',
                        t.state === 'done' ? 'bg-success' : 'bg-white/14'
                      )}
                    />
                  )}
                  <button
                    type="button"
                    onClick={() => setOpenStep(t.key)}
                    className="group flex min-h-11 min-w-0 flex-1 items-start gap-3 rounded-xl px-2 py-2.5 text-left -outline-offset-2 transition-colors hover:bg-white/6 active:bg-white/10"
                    aria-haspopup="dialog"
                  >
                    <StepState
                      state={t.state}
                      // A USDT deposit being watched already shows the
                      // screen's one live dot.
                      live={
                        !(
                          phase === 'awaiting' &&
                          isUsdtNetwork(swap.network) &&
                          !!swap.payinAddress
                        )
                      }
                    />
                    <div className="min-w-0 flex-1 pt-0.5">
                      <p
                        className={cn(
                          'text-[15px] leading-tight',
                          t.state === 'pending'
                            ? 'text-muted-foreground'
                            : 'font-semibold'
                        )}
                      >
                        {t.label}
                      </p>
                      {t.detail && (
                        <p className="mt-1 truncate text-xs tabular-nums text-muted-foreground">
                          {t.detail}
                        </p>
                      )}
                    </div>
                    <ChevronRight
                      className="mt-1 size-4 shrink-0 text-subtle transition-transform group-hover:translate-x-0.5"
                      aria-hidden
                    />
                  </button>
                </li>
              ))}
            </ol>
            {swap.receiptUrl && <BankReceipt url={swap.receiptUrl} />}
            {swap.provider === 'bullbitcoin' && phase === 'completed' && (
              <BullReceipt swapId={swap.id} className="order-3" />
            )}
            <SwapStepDialog
              step={openStep}
              state={timeline.find(t => t.key === openStep)?.state ?? 'pending'}
              swap={swap}
              phase={phase}
              account={account ?? null}
              onClose={() => setOpenStep(null)}
            />
          </div>
        </div>
      </div>
    </Card>
  )
}

/** Drop an unpaid order, after a confirm. */
function CancelOrderButton({
  swapId,
  provider,
  onchain,
  refetch
}: {
  swapId: string
  provider: string
  onchain?: boolean
  refetch: () => Promise<void>
}) {
  const { apiClient } = useAuth()
  const [busy, setBusy] = useState(false)

  async function cancel() {
    setBusy(true)
    try {
      await apiClient.post(`/api/wallet/swaps/${swapId}/cancel`, {})
      invalidateApiPath('/api/wallet/swaps')
      await refetch()
      toast.success('Order canceled')
    } catch (err) {
      toast.error(
        err instanceof Error && err.message
          ? err.message
          : 'Could not cancel the order'
      )
      // A refusal means the order is not what this screen shows.
      void refetch()
    } finally {
      setBusy(false)
    }
  }

  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          className="text-danger hover:bg-danger/12 hover:text-danger"
          disabled={busy}
        >
          {busy ? <Spinner size={16} /> : <X />}
          Cancel order
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Cancel this order?</AlertDialogTitle>
          <AlertDialogDescription>
            {onchain
              ? `Don’t send to this address afterwards — if you already sent, wait for ${provider} to see the transaction instead.`
              : 'Don’t pay this invoice afterwards — if you already scanned it elsewhere, check that wallet first.'}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Keep order</AlertDialogCancel>
          <AlertDialogAction
            onClick={cancel}
            className={buttonVariants({ variant: 'destructive' })}
          >
            Cancel order
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

const PAY_STEP = ['', 'Connecting to wallet…', 'Paying…', 'Confirming…']

/** Pay a created-but-unpaid order: on-chain deposit QR, or a wallet. */
function PayPanel({
  swap,
  refetch
}: {
  swap: Swap
  refetch: () => Promise<void>
}) {
  if (swap.network !== 'lightning' && swap.payinAddress) {
    return (
      <div className="lw-inset flex animate-fade flex-col gap-4 rounded-2xl p-4 sm:p-5">
        <p className="text-[13px] leading-relaxed text-muted-foreground">
          {ONCHAIN_AWAITING}
        </p>
        <SwapDeposit swap={swap} />
        {swap.expiresAt && (
          <p className="text-center text-xs tabular-nums text-subtle">
            Send before {formatDateTime(swap.expiresAt)}
          </p>
        )}
      </div>
    )
  }
  return <LightningPayPanel swap={swap} refetch={refetch} />
}

/** Of a `closed` order only a payment made, or without an outcome, is left. */
function LightningPayPanel({
  swap,
  refetch,
  closed
}: {
  swap: Swap
  refetch: () => Promise<void>
  closed?: boolean
}) {
  const payment = useSwapPayment(swap)
  const [step, setStep] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const paying = step > 0

  async function checkUnresolved(unresolved: UnresolvedPayment) {
    setError(null)
    try {
      const { paid, notPaid } = en.shared.unresolvedPayment
      toast.success(
        (await payment.checkUnresolved(unresolved)) ? paid : notPaid
      )
      void refetch()
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : 'Could not check the payment'
      )
    }
  }

  async function checkProof(paymentHash: string) {
    try {
      if (await payment.sendProof(swap.id, paymentHash)) {
        toast.success('Payment confirmed')
      } else {
        toast.error('None of your wallets answered with the proof')
      }
    } catch (err) {
      toast.error(
        `The proof could not be sent: ${err instanceof Error ? err.message : 'unknown error'}`
      )
    }
    // The provider may know of the payment without it.
    await refetch()
  }

  async function pay(again: string[] = []) {
    setError(null)
    try {
      await payment.pay(swap, setStep, again)
      // Before "Pay" comes back: the order is paid now.
      await refetch()
    } catch (err) {
      void refetch()
      setError(
        err instanceof Error && err.message
          ? err.message
          : 'The payment did not go through'
      )
    } finally {
      setStep(0)
    }
  }

  // Not offered to pay again: only its proof is missing.
  if (payment.paidHash && !paying) {
    return (
      <PaidNotice
        ready={!!payment.wallets || !payment.walletsLoading}
        onCheck={() => checkProof(payment.paidHash!)}
      />
    )
  }

  const notice = payment.unresolved && !paying && (
    <UnresolvedPaymentNotice
      payment={payment.unresolved}
      onCheck={() => checkUnresolved(payment.unresolved!)}
      onPayAgain={closed ? undefined : pay}
      payAgainDisabled={!payment.canPay}
      onDismiss={payment.dismiss}
    />
  )
  if (closed) {
    return payment.unresolved?.orderId === swap.id ? notice : null
  }

  return (
    <div className="lw-inset flex animate-fade flex-col gap-4 rounded-2xl p-4 sm:p-5">
      <p className="text-[13px] leading-relaxed text-muted-foreground">
        {BODY.awaiting}
      </p>
      <WalletPicker payment={payment} bolt11={swap.bolt11} />
      {error && !payment.unresolved && (
        <p className="flex items-start gap-2 text-xs text-danger">
          <CircleAlert className="mt-px size-3.5 shrink-0" aria-hidden />
          {error}
        </p>
      )}
      {notice ||
        (payment.method !== INVOICE && (
          <Button
            size="lg"
            className="w-full"
            disabled={paying || !payment.canPay}
            onClick={() => pay()}
          >
            {paying ? <Spinner size={16} /> : <Zap />}
            {paying ? PAY_STEP[step] : `Pay ${formatSats(swap.amountSats)}`}
          </Button>
        ))}
      {swap.expiresAt && (
        <p className="text-center text-xs tabular-nums text-subtle">
          Invoice expires {formatDateTime(swap.expiresAt)}
        </p>
      )}
    </div>
  )
}

/** The invoice is paid, and the order does not know it. */
function PaidNotice({
  ready,
  onCheck
}: {
  ready: boolean
  /** Handles its own errors. */
  onCheck: () => Promise<void>
}) {
  const [checking, setChecking] = useState(false)
  async function check() {
    setChecking(true)
    await onCheck()
    setChecking(false)
  }
  return (
    <div className="flex animate-fade flex-col gap-3">
      <Alert variant="warning">
        <CircleAlert className="size-4" aria-hidden />
        <AlertTitle>You already paid this order.</AlertTitle>
        <AlertDescription>
          The order does not show the payment yet. Do not pay it again: check
          the payment to send its proof from your wallet.
        </AlertDescription>
      </Alert>
      <Button size="lg" disabled={checking || !ready} onClick={check}>
        {checking && <Spinner size={16} className="text-current" />}
        {checking ? 'Checking…' : 'Check payment'}
      </Button>
    </div>
  )
}

function Card({ children }: { children: React.ReactNode }) {
  return (
    <section className="lw-card animate-fade rounded-3xl p-5 sm:p-8">
      {children}
    </section>
  )
}

function Row({
  label,
  value,
  mono
}: {
  label: string
  value: React.ReactNode
  mono?: boolean
}) {
  return (
    <div className="flex min-h-11 items-center justify-between gap-4 py-2">
      <dt className="shrink-0 text-muted-foreground">{label}</dt>
      <dd
        className={cn(
          'min-w-0 truncate text-right font-medium tabular-nums',
          mono && 'font-mono text-xs'
        )}
      >
        {value}
      </dd>
    </div>
  )
}

/** The provider's transfer receipt (Wapu sends an image), shown inline. */
function BankReceipt({ url }: { url: string }) {
  const [broken, setBroken] = useState(false)
  return (
    <figure className="order-3 flex animate-fade flex-col gap-3">
      <figcaption className="flex items-center justify-between text-sm font-semibold">
        Bank receipt
        <a
          href={url}
          target="_blank"
          rel="noreferrer"
          className="relative inline-flex items-center gap-1 text-xs font-medium text-tone-light underline-offset-4 before:absolute before:-inset-x-2 before:-inset-y-3.5 hover:underline"
        >
          Open <ExternalLink className="size-3.5" aria-hidden />
        </a>
      </figcaption>
      {broken ? (
        <a
          href={url}
          target="_blank"
          rel="noreferrer"
          className="flex min-h-11 items-center rounded-xl border border-border px-4 py-3 text-sm font-medium text-tone-light underline-offset-4 hover:underline"
        >
          View the bank receipt
        </a>
      ) : (
        <a href={url} target="_blank" rel="noreferrer" className="block">
          {/* Provider-hosted receipt image. */}
          <img
            src={url}
            alt="Bank transfer receipt"
            onError={() => setBroken(true)}
            className="max-h-[28rem] w-full rounded-2xl border border-border bg-white object-contain"
          />
        </a>
      )}
    </figure>
  )
}
