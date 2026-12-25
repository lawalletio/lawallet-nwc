'use client'

import { useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import { Check, CircleAlert, Clock, ExternalLink, X } from 'lucide-react'
import { toast } from 'sonner'
import { useAuth } from '@/components/admin/auth-context'
import { ScreenHeader } from '@/components/wallet/shared/screen-header'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Spinner } from '@/components/ui/spinner'
import { AmountHint } from '@/components/shared/amount-hint'
import { formatArs } from '@/components/admin/swaps/swap-shared'
import { parseArs } from '@/lib/client/parse-amount'
import { invalidateApiPath, useApi } from '@/lib/client/hooks/use-api'
import { deadlineOnArrival, useExpired } from '@/lib/client/hooks/use-expired'
import { useSettings } from '@/lib/client/hooks/use-settings'
import { payInvoice } from '@/lib/client/nwc'
import { lookupPayment } from '@/lib/client/nwc/pay'
import { resolvePayingWallet } from '@/lib/client/wallet-nwc'
import { useUnresolvedPayments } from '@/lib/client/hooks/use-unresolved-payment'
import {
  wasInvoicePaid,
  type UnresolvedPayment
} from '@/lib/client/nwc/unresolved-payments'
import { useT } from '@/lib/client/i18n'
import {
  isClosedUnchecked,
  isPaidButClosed
} from '@/lib/integrations/swap-provider'
import { errorText, nwcErrorText } from '@/lib/client/i18n/errors'
import { InvoicePaidError } from '@/lib/client/nwc/errors'
import { cn } from '@/lib/utils'
import { UnresolvedPaymentNotice } from '@/components/shared/unresolved-payment-notice'
import {
  NetworkPicker,
  SwapDeposit,
  isUsdtNetwork,
  usdtNetworkLabel,
  type PayinTx,
  type SwapNetwork
} from '@/components/admin/swaps/onchain-pay'

type Provider = 'bullbitcoin' | 'wapu'

interface Quote {
  provider: Provider
  sats: number | null
  arsPerBtc: number | null
  minArs: number | null
  error?: string
}

interface AliasLookup {
  cvu: string
  alias: string | null
  bank: string
  owners: { name: string }[]
}

interface Swap {
  id: string
  provider: Provider
  destination: string
  holderName: string | null
  amountArs: number
  amountSats: number
  amountUsdt: number | null
  network: SwapNetwork
  bolt11: string | null
  paymentHash: string | null
  payinAddress: string | null
  bip21: string | null
  payinTx: PayinTx | null
  createdAt: string
  expiresAt: string | null
  paidAt: string | null
  status: 'PENDING' | 'COMPLETED' | 'FAILED' | 'EXPIRED' | 'CANCELED'
  providerStatus: string | null
  receiptUrl: string | null
}

interface UserMeResponse {
  effectiveNwcString: string | null
  nwcString: string
  walletId?: string | null
}

const PROVIDER_NAMES: Record<Provider, string> = {
  bullbitcoin: 'Bull Bitcoin',
  wapu: 'Wapu'
}
const DEST_RE = /^(\d{22}|[a-zA-Z0-9.-]{6,20})$/
const CBU_RE = /^\d{22}$/
const POLL_MS = 5_000

// The kit's field: a quiet label above, a one-line message with an icon below.
const FIELD_LABEL = 'block text-[13px] font-medium text-muted-foreground'
const FIELD_MESSAGE = 'flex animate-fade items-start gap-1.5 text-[13px]'
const FIELD_MESSAGE_ICON = 'mt-0.5 size-3.5 shrink-0'

/** Debounced copy of `value`. */
function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value)
  useEffect(() => {
    const id = setTimeout(() => setV(value), ms)
    return () => clearTimeout(id)
  }, [value, ms])
  return v
}

export function CashOutHeader() {
  const t = useT()
  return <ScreenHeader title={t.cashOut.title} closeStyle />
}

export function CashOutScreen() {
  const t = useT()
  const router = useRouter()
  const { apiClient } = useAuth()
  const { data: settings } = useSettings()
  const { data: me } = useApi<UserMeResponse>('/api/users/me')
  const aliasEnabled = settings?.integration_alias === 'true'
  const wapuEnabled = settings?.integration_wapu === 'true'

  const [amount, setAmount] = useState('')
  const [destination, setDestination] = useState('')
  // Null until typed: the name the lookup found is used meanwhile.
  const [typedName, setTypedName] = useState<string | null>(null)
  const [provider, setProvider] = useState<Provider | null>(null)
  const [network, setNetwork] = useState<SwapNetwork>('lightning')
  const [payjoin, setPayjoin] = useState(false)
  const onchain = network === 'bitcoin'
  const usdt = isUsdtNetwork(network)
  const [swap, setSwap] = useState<Swap | null>(null)
  const [step, setStep] = useState<'form' | 'confirm' | 'status'>('form')
  const [busy, setBusy] = useState<'order' | 'pay' | 'proof' | null>(null)
  const [deadline, setDeadline] = useState<number | null>(null)
  const expired = useExpired(deadline)
  const { account, payments, to, check, dismiss } = useUnresolvedPayments()

  const understood = parseArs(amount)
  const amountArs = understood ?? 0
  const dest = destination.trim()
  const destValid = DEST_RE.test(dest)
  const debouncedAmount = useDebounced(amountArs, 600)
  const debouncedDest = useDebounced(destValid ? dest : '', 500)

  // Quotes per provider for the typed amount. Results are keyed by the
  // amount they answer, so a stale answer reads as "still loading".
  const [quoteResult, setQuoteResult] = useState<{
    amount: number
    quotes: Quote[]
  } | null>(null)
  useEffect(() => {
    if (!debouncedAmount) return
    let cancelled = false
    apiClient
      .get<Quote[]>(`/api/wallet/swaps/quote?amountArs=${debouncedAmount}`)
      .catch(() => [] as Quote[])
      .then(q => {
        if (!cancelled) setQuoteResult({ amount: debouncedAmount, quotes: q })
      })
    return () => {
      cancelled = true
    }
  }, [apiClient, debouncedAmount])
  const quotes =
    quoteResult?.amount === debouncedAmount ? quoteResult.quotes : null

  // Wapu's USDT price for the same amount, once USDT is picked. `usdt: null`
  // means the quote failed; a stale answer reads as "still loading".
  const [usdtResult, setUsdtResult] = useState<{
    key: string
    usdt: number | null
  } | null>(null)
  const usdtKey = `${debouncedAmount}|${network}`
  useEffect(() => {
    if (!usdt || !debouncedAmount) return
    let cancelled = false
    apiClient
      .get<{ usdt: number }>(
        `/api/wallet/swaps/usdt/quote?amountArs=${debouncedAmount}&network=${network}`
      )
      .then(q => q.usdt)
      .catch(() => null)
      .then(v => {
        if (!cancelled) setUsdtResult({ key: usdtKey, usdt: v })
      })
    return () => {
      cancelled = true
    }
  }, [apiClient, usdt, debouncedAmount, network, usdtKey])
  const usdtQuote = usdtResult?.key === usdtKey ? usdtResult : null

  // Owner + bank preview through the alias integration, keyed the same way.
  const lookupKey = aliasEnabled ? debouncedDest : ''
  const [lookupResult, setLookupResult] = useState<{
    key: string
    data: AliasLookup | null
  } | null>(null)
  useEffect(() => {
    if (!lookupKey) return
    let cancelled = false
    apiClient
      .get<AliasLookup>(`/api/wallet/alias/${encodeURIComponent(lookupKey)}`)
      .catch(() => null)
      .then(data => {
        if (cancelled) return
        setLookupResult({ key: lookupKey, data })
        if (data?.owners[0]?.name) setTypedName(null)
      })
    return () => {
      cancelled = true
    }
  }, [apiClient, lookupKey])
  const lookup:
    | { status: 'idle' | 'loading' | 'missing' }
    | { status: 'found'; data: AliasLookup } =
    !aliasEnabled || !destValid
      ? { status: 'idle' }
      : lookupResult?.key !== dest
        ? { status: 'loading' }
        : lookupResult.data
          ? { status: 'found', data: lookupResult.data }
          : { status: 'missing' }
  const holderName =
    typedName ??
    (lookup.status === 'found' ? lookup.data.owners[0]?.name : null) ??
    ''

  // Poll the transfer until the provider settles it — and, for an on-chain
  // order, from the deposit screen until Bull Bitcoin sees the transaction.
  const awaitingTx =
    step === 'confirm' && !!swap && swap.network !== 'lightning'
  useEffect(() => {
    if (step !== 'status' && !awaitingTx) return
    if (!swap || swap.status !== 'PENDING') return
    const id = setInterval(() => {
      apiClient
        .get<Swap>(`/api/wallet/swaps/${swap.id}`)
        .then(next => {
          setSwap(next)
          if (
            next.paidAt ||
            next.status !== 'PENDING' ||
            isPaidButClosed(next)
          ) {
            setStep('status')
          }
        })
        .catch(() => {})
    }, POLL_MS)
    return () => clearInterval(id)
  }, [apiClient, step, swap, awaitingTx])

  function providerBlocker(q: Quote): string | null {
    if (onchain && q.provider !== 'bullbitcoin') return t.cashOut.bullOnly
    if (usdt && q.provider !== 'wapu') return t.cashOut.wapuOnly
    if (usdt && usdtQuote?.usdt === null) return t.cashOut.unavailable
    if (q.error || q.sats == null) return t.cashOut.unavailable
    if (q.minArs && amountArs < q.minArs) {
      return t.cashOut.minimum(formatArs(q.minArs))
    }
    // Bull Bitcoin pays to CBU/CVU only; an alias works once resolved.
    if (
      q.provider === 'bullbitcoin' &&
      destValid &&
      !CBU_RE.test(dest) &&
      !(lookup.status === 'found' && lookup.data.cvu)
    ) {
      return t.cashOut.needsCbu
    }
    return null
  }

  const selected = quotes?.find(q => q.provider === provider)
  const canContinue =
    destValid &&
    amountArs > 0 &&
    holderName.trim() !== '' &&
    !!selected &&
    providerBlocker(selected) === null &&
    (!usdt || !!usdtQuote?.usdt)

  async function createOrder() {
    if (!canContinue || !provider) return
    setBusy('order')
    try {
      const base = {
        amountArs,
        destination: dest,
        holderName: holderName.trim()
      }
      const created = usdt
        ? await apiClient.post<Swap>('/api/wallet/swaps/usdt', {
            ...base,
            network
          })
        : onchain
          ? await apiClient.post<Swap>('/api/wallet/swaps/onchain', {
              ...base,
              payjoin
            })
          : await apiClient.post<Swap>('/api/wallet/swaps', {
              ...base,
              provider
            })
      setSwap(created)
      setDeadline(deadlineOnArrival(created))
      setStep('confirm')
    } catch (err) {
      toast.error(errorText(t, err, t.cashOut.createFailed))
    } finally {
      setBusy(null)
    }
  }

  /** A payment of an order that may not be the one on screen. */
  async function checkUnresolved(payment: UnresolvedPayment) {
    try {
      if (!(await check(payment))) {
        toast.success(t.shared.unresolvedPayment.notPaid)
        return
      }
      const order = await apiClient
        .get<Swap>(`/api/wallet/swaps/${payment.orderId}`)
        .catch(() => (swap?.id === payment.orderId ? swap : null))
      if (order) {
        setSwap(order)
        setStep('status')
      } else {
        toast.success(t.shared.unresolvedPayment.paid)
      }
    } catch (err) {
      toast.error(nwcErrorText(t, err))
    }
  }

  async function pay(again?: string[]) {
    if (!swap?.bolt11 || busy) return
    setBusy('pay')
    try {
      const { nwc, walletId } = await resolvePayingWallet(
        () => apiClient.get<UserMeResponse>('/api/users/me'),
        me
      )
      invalidateApiPath('/api/users/me')
      if (!nwc) {
        toast.error(t.cashOut.noWallet)
        return
      }
      const { preimage } = await payInvoice(nwc, swap.bolt11, undefined, {
        account,
        destination: swap.destination,
        walletId,
        orderId: swap.id,
        again
      })
      // Best effort: the status offers to send a proof that fails here.
      await apiClient
        .post<Swap>(`/api/wallet/swaps/${swap.id}/paid`, { preimage })
        .then(setSwap)
        .catch(() => {})
      setStep('status')
    } catch (err) {
      if (err instanceof InvoicePaidError) {
        toast.success(nwcErrorText(t, err))
        setStep('status')
        return
      }
      toast.error(nwcErrorText(t, err, t.cashOut.paymentFailed))
    } finally {
      setBusy(null)
    }
  }

  /** Sends the proof of a paid order if the wallet has it. It never pays. */
  async function sendProof(paymentHash: string) {
    if (!swap || busy) return
    setBusy('proof')
    try {
      const { nwc } = await resolvePayingWallet(
        () => apiClient.get<UserMeResponse>('/api/users/me'),
        me
      )
      const answer = nwc ? await lookupPayment(nwc, paymentHash) : null
      if (answer?.state !== 'paid') {
        toast.error(t.cashOut.proofMissing)
        return
      }
      setSwap(
        await apiClient.post<Swap>(`/api/wallet/swaps/${swap.id}/paid`, {
          preimage: answer.result.preimage
        })
      )
    } catch (err) {
      toast.error(errorText(t, err, t.cashOut.proofFailed))
    } finally {
      setBusy(null)
    }
  }

  if (step === 'status' && swap) {
    // This browser paid the invoice, and the order does not know it.
    const paidHash =
      !swap.paidAt &&
      swap.status !== 'COMPLETED' &&
      swap.paymentHash &&
      wasInvoicePaid(swap.paymentHash)
        ? swap.paymentHash
        : null
    const failed =
      swap.status === 'FAILED' ||
      swap.status === 'EXPIRED' ||
      swap.status === 'CANCELED'
    const Icon = swap.status === 'COMPLETED' ? Check : failed ? X : Clock
    return (
      <div className="flex min-h-0 flex-1 flex-col px-4">
        <div className="flex flex-1 animate-fade flex-col items-center justify-center gap-4 py-6 text-center">
          <span
            className={cn(
              'grid size-20 place-items-center rounded-full ring-1 ring-inset',
              swap.status === 'COMPLETED' &&
                'animate-success-pop bg-success/14 text-success ring-success/40',
              failed && 'bg-danger/14 text-danger ring-danger/40',
              swap.status === 'PENDING' &&
                'bg-white/8 text-muted-foreground ring-white/10'
            )}
          >
            <Icon className="size-9" strokeWidth={2.5} aria-hidden />
          </span>
          <h2 className="mt-2 text-[28px] font-extrabold leading-tight tracking-tight text-foreground">
            {isPaidButClosed(swap)
              ? t.cashOut.reviewTitle
              : t.cashOut.status[swap.status]}
          </h2>
          <p className="max-w-xs text-[15px] leading-relaxed text-muted-foreground">
            {swap.status === 'COMPLETED'
              ? t.cashOut.completedBody
              : swap.status === 'FAILED'
                ? t.cashOut.failedBody
                : swap.status === 'EXPIRED' || swap.status === 'CANCELED'
                  ? swap.payinTx
                    ? t.cashOut.depositBody
                    : isClosedUnchecked(swap)
                      ? t.cashOut.uncheckedBody
                      : t.cashOut.expiredBody
                  : isPaidButClosed(swap)
                    ? t.cashOut.closedBody
                    : swap.amountUsdt != null
                      ? t.cashOut.pendingBodyUsdt
                      : t.cashOut.pendingBody}
          </p>
          {/* What "contact the admin" asks them to quote. */}
          {(failed || isPaidButClosed(swap)) && (
            <p className="max-w-full break-all text-[13px] text-muted-foreground">
              {t.cashOut.orderId}{' '}
              <span className="select-all font-mono text-foreground">
                {swap.id}
              </span>
            </p>
          )}
          <p className="lw-balance mt-2 text-4xl text-foreground">
            <span className="text-xl font-medium text-muted-foreground">
              ARS
            </span>{' '}
            {swap.amountArs.toLocaleString('es-AR', {
              maximumFractionDigits: 2
            })}
          </p>
          {swap.status === 'PENDING' && (
            <Spinner size={16} className="text-tone-light" />
          )}
          {swap.receiptUrl && (
            <Button asChild variant="link">
              <a href={swap.receiptUrl} target="_blank" rel="noreferrer">
                {t.cashOut.receipt} <ExternalLink />
              </a>
            </Button>
          )}
        </div>
        <div className="shrink-0 space-y-3 pb-[calc(1rem+env(safe-area-inset-bottom))] pt-3">
          {paidHash && (
            <>
              <Alert variant="warning">
                <CircleAlert className="size-4" aria-hidden />
                <AlertDescription>{t.cashOut.proofPending}</AlertDescription>
              </Alert>
              <Button
                size="lg"
                variant="secondary"
                className="w-full"
                disabled={!!busy}
                onClick={() => sendProof(paidHash)}
              >
                {busy && <Spinner size={16} className="text-current" />}
                {busy
                  ? t.shared.unresolvedPayment.checking
                  : t.shared.unresolvedPayment.check}
              </Button>
            </>
          )}
          <Button
            size="lg"
            className="w-full"
            onClick={() => router.replace('/wallet')}
          >
            {t.cashOut.done}
          </Button>
        </div>
      </div>
    )
  }

  if (step === 'confirm' && swap) {
    const rows: [string, string][] = [
      [t.cashOut.theyReceive, formatArs(swap.amountArs)],
      [
        t.cashOut.to,
        swap.holderName
          ? `${swap.holderName} · ${swap.destination}`
          : swap.destination
      ],
      [
        t.cashOut.via,
        `${PROVIDER_NAMES[swap.provider]} · ${
          isUsdtNetwork(swap.network)
            ? `USDT (${usdtNetworkLabel(swap.network)})`
            : swap.network === 'bitcoin'
              ? t.cashOut.onchain.onchain
              : t.cashOut.onchain.lightning
        }`
      ]
    ]
    const deposit = swap.network !== 'lightning' && !!swap.payinAddress
    const unresolved = busy === 'pay' ? null : to(swap.destination, swap.id)
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden px-4">
        <div className="min-h-0 flex-1 animate-fade space-y-4 overflow-y-auto overscroll-y-contain pb-4">
          <section className="flex flex-col items-center gap-3 px-2 pb-4 pt-6 text-center">
            <span className="lw-label">{t.cashOut.youPay}</span>
            <div className="flex flex-wrap items-baseline justify-center gap-x-2">
              <span className="lw-balance text-[clamp(2.75rem,14vw,3.75rem)] text-foreground">
                {swap.amountUsdt ?? swap.amountSats.toLocaleString()}
              </span>
              <span className="text-xl font-medium text-muted-foreground">
                {swap.amountUsdt != null ? 'USDT' : 'sats'}
              </span>
            </div>
          </section>
          <dl className="lw-card rounded-3xl px-4 py-1 text-[15px]">
            {rows.map(([k, v]) => (
              <div
                key={k}
                className="flex justify-between gap-4 border-t py-3 lw-hairline first:border-t-0"
              >
                <dt className="shrink-0 text-muted-foreground">{k}</dt>
                <dd className="break-all text-right font-medium tabular-nums text-foreground">
                  {v}
                </dd>
              </div>
            ))}
          </dl>
          {deposit && (
            // The deposit is about one network, so it takes that network's tone.
            <section
              data-tone={isUsdtNetwork(swap.network) ? 'usdt' : 'btc'}
              className="lw-card rounded-3xl px-4 py-5"
            >
              <SwapDeposit swap={swap} labels={t.cashOut.onchain} />
              {swap.expiresAt && (
                <p className="mt-4 text-center text-[13px] tabular-nums text-muted-foreground">
                  {t.cashOut.sendBefore(
                    new Date(swap.expiresAt).toLocaleTimeString([], {
                      hour: '2-digit',
                      minute: '2-digit'
                    })
                  )}
                </p>
              )}
              <p className="mt-3 flex items-center justify-center gap-2 text-[13px] text-muted-foreground">
                <Spinner size={12} className="text-tone-light" />{' '}
                {t.cashOut.waitingTx}
              </p>
            </section>
          )}
        </div>
        {!deposit && (
          <div className="-mx-4 shrink-0 border-t px-4 pb-[calc(1rem+env(safe-area-inset-bottom))] pt-3 lw-hairline">
            {unresolved && (
              <UnresolvedPaymentNotice
                payment={unresolved}
                labels={t.shared.unresolvedPayment}
                onCheck={() => checkUnresolved(unresolved)}
                onPayAgain={expired ? undefined : pay}
                onDismiss={dismiss}
              />
            )}
            {expired && busy !== 'pay' ? (
              <div className={cn('space-y-3', unresolved && 'mt-3')}>
                <p className={cn(FIELD_MESSAGE, 'text-muted-foreground')}>
                  <Clock className={FIELD_MESSAGE_ICON} aria-hidden />
                  {t.cashOut.orderExpired}
                </p>
                <Button
                  size="lg"
                  className="w-full"
                  disabled={!!busy}
                  onClick={createOrder}
                >
                  {busy && <Spinner size={16} className="text-current" />}
                  {busy ? t.cashOut.creating : t.cashOut.newOrder}
                </Button>
              </div>
            ) : unresolved ? null : (
              <Button
                size="lg"
                className="w-full"
                disabled={!!busy}
                onClick={() => pay()}
              >
                {busy ? (
                  <>
                    <Spinner size={16} className="text-current" />{' '}
                    {t.cashOut.paying}
                  </>
                ) : (
                  t.cashOut.pay(swap.amountSats.toLocaleString())
                )}
              </Button>
            )}
          </div>
        )}
      </div>
    )
  }

  const unresolvedOrder = payments.findLast(p => p.orderId && !p.passed)
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden px-4">
      <div className="-mx-1 min-h-0 flex-1 space-y-5 overflow-y-auto overscroll-y-contain px-1 pb-4 pt-2">
        {unresolvedOrder && (
          <UnresolvedPaymentNotice
            payment={unresolvedOrder}
            labels={t.shared.unresolvedPayment}
            onCheck={() => checkUnresolved(unresolvedOrder)}
            onDismiss={dismiss}
          />
        )}
        <div className="space-y-2">
          <Label htmlFor="cash-out-amount" className={FIELD_LABEL}>
            {t.cashOut.amountLabel}
          </Label>
          <div className="relative">
            <Input
              id="cash-out-amount"
              inputMode="decimal"
              placeholder={t.cashOut.amountPlaceholder}
              value={amount}
              onChange={e => setAmount(e.target.value)}
              aria-invalid={amount.trim() !== '' && understood === null}
              aria-describedby="cash-out-amount-hint"
              className="pr-14 tabular-nums"
            />
            <span
              aria-hidden
              className="pointer-events-none absolute right-4 top-1/2 -translate-y-1/2 font-mono text-xs text-subtle"
            >
              ARS
            </span>
          </div>
          <AmountHint
            id="cash-out-amount-hint"
            text={amount}
            understood={understood === null ? null : formatArs(understood)}
            error={t.cashOut.amountUnclear}
          />
        </div>

        <div className="space-y-2">
          <Label htmlFor="cash-out-destination" className={FIELD_LABEL}>
            {t.cashOut.destinationLabel}
          </Label>
          <Input
            id="cash-out-destination"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            placeholder={t.cashOut.destinationPlaceholder}
            value={destination}
            onChange={e => {
              setDestination(e.target.value)
              // The name belongs to the account it was given for.
              setTypedName(null)
            }}
            aria-invalid={dest !== '' && !destValid}
          />
          {dest !== '' && !destValid && (
            <p className={cn(FIELD_MESSAGE, 'text-danger')}>
              <CircleAlert className={FIELD_MESSAGE_ICON} aria-hidden />
              {t.cashOut.destinationInvalid}
            </p>
          )}
          {lookup.status === 'loading' && (
            <p className={cn(FIELD_MESSAGE, 'text-muted-foreground')}>
              <Spinner size={12} className="mt-0.5 shrink-0 text-current" />
              {t.cashOut.lookingUp}
            </p>
          )}
          {lookup.status === 'missing' && (
            <p className={cn(FIELD_MESSAGE, 'text-danger')}>
              <CircleAlert className={FIELD_MESSAGE_ICON} aria-hidden />
              {t.cashOut.notFound}
            </p>
          )}
          {lookup.status === 'found' && (
            <p className={cn(FIELD_MESSAGE, 'text-muted-foreground')}>
              <Check
                className={cn(FIELD_MESSAGE_ICON, 'text-success')}
                aria-hidden
              />
              <span>
                {lookup.data.owners[0]?.name} ·{' '}
                {t.cashOut.bank(lookup.data.bank)}
              </span>
            </p>
          )}
        </div>

        <div className="space-y-2">
          <Label htmlFor="cash-out-holder" className={FIELD_LABEL}>
            {t.cashOut.holderLabel}
          </Label>
          <Input
            id="cash-out-holder"
            value={holderName}
            onChange={e => setTypedName(e.target.value)}
          />
        </div>

        {debouncedAmount > 0 && (
          <NetworkPicker
            network={network}
            onNetwork={n => {
              setNetwork(n)
              // On-chain is Bull Bitcoin only, USDT is Wapu only; pick it.
              if (n === 'bitcoin') setProvider('bullbitcoin')
              if (isUsdtNetwork(n)) setProvider('wapu')
            }}
            payjoin={payjoin}
            onPayjoin={setPayjoin}
            usdt={wapuEnabled}
            labels={t.cashOut.onchain}
          />
        )}

        {debouncedAmount > 0 && (
          <fieldset className="animate-fade space-y-2">
            <legend className={cn(FIELD_LABEL, 'mb-2')}>
              {t.cashOut.providerLabel}
            </legend>
            {!quotes && (
              <p className={cn(FIELD_MESSAGE, 'text-muted-foreground')}>
                <Spinner size={12} className="mt-0.5 shrink-0 text-current" />{' '}
                {t.cashOut.quoting}
              </p>
            )}
            {quotes?.length === 0 && (
              <p className={cn(FIELD_MESSAGE, 'text-muted-foreground')}>
                {t.cashOut.noProviders}
              </p>
            )}
            {quotes?.map(q => {
              const blocker = providerBlocker(q)
              const active = provider === q.provider
              return (
                <button
                  key={q.provider}
                  type="button"
                  disabled={blocker !== null}
                  aria-pressed={active}
                  onClick={() => setProvider(q.provider)}
                  className={cn(
                    'flex min-h-14 w-full items-center gap-3 rounded-2xl px-4 py-3 text-left text-[15px] transition-[background-color,transform,translate,scale,rotate] active:scale-[0.985] active:duration-80 disabled:pointer-events-none disabled:opacity-50',
                    active
                      ? 'lw-tint'
                      : 'bg-white/5 ring-1 ring-inset ring-input hover:bg-white/8'
                  )}
                >
                  <span
                    aria-hidden
                    className={cn(
                      'grid size-5 shrink-0 place-items-center rounded-full',
                      active
                        ? 'bg-primary text-primary-foreground'
                        : 'ring-1 ring-inset ring-input'
                    )}
                  >
                    {active && <Check className="size-3" strokeWidth={3} />}
                  </span>
                  <span className="flex-1 font-medium text-foreground">
                    {PROVIDER_NAMES[q.provider]}
                  </span>
                  <span
                    className={cn(
                      'text-right tabular-nums',
                      active
                        ? 'font-medium text-foreground'
                        : 'text-muted-foreground'
                    )}
                  >
                    {blocker ??
                      (usdt
                        ? usdtQuote?.usdt
                          ? t.cashOut.quoteUsdt(String(usdtQuote.usdt))
                          : t.cashOut.quoting
                        : t.cashOut.quoteSats((q.sats ?? 0).toLocaleString()))}
                  </span>
                </button>
              )
            })}
          </fieldset>
        )}
      </div>

      <div className="-mx-4 shrink-0 border-t px-4 pb-[calc(1rem+env(safe-area-inset-bottom))] pt-3 lw-hairline">
        <Button
          size="lg"
          className="w-full"
          disabled={!canContinue || !!busy}
          onClick={createOrder}
        >
          {busy ? (
            <>
              <Spinner size={16} className="text-current" />{' '}
              {t.cashOut.creating}
            </>
          ) : (
            t.cashOut.continue
          )}
        </Button>
      </div>
    </div>
  )
}
