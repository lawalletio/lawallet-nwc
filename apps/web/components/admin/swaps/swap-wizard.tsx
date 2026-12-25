'use client'

import { useEffect, useRef, useState } from 'react'
import { AlertCircle, ArrowLeft, Lock, Zap } from 'lucide-react'
import { toast } from 'sonner'
import { useAuth } from '@/components/admin/auth-context'
import { Button } from '@/components/ui/button'
import { Alert } from '@/components/ui/alert'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import { Spinner } from '@/components/ui/spinner'
import { ARS_UNCLEAR, AmountHint } from '@/components/shared/amount-hint'
import { parseArs } from '@/lib/client/parse-amount'
import { useDebouncedValue } from '@/lib/client/hooks/use-debounced-value'
import { deadlineOnArrival, useExpired } from '@/lib/client/hooks/use-expired'
import { useSettings } from '@/lib/client/hooks/use-settings'
import { cn } from '@/lib/utils'
import en from '@/lib/client/i18n/en'
import {
  InvoicePaidError,
  PaymentUnconfirmedError
} from '@/lib/client/nwc/errors'
import type { UnresolvedPayment } from '@/lib/client/nwc/unresolved-payments'
import { UnresolvedPaymentNotice } from '@/components/shared/unresolved-payment-notice'
import { swapRecipients } from '@/lib/client/swap-recipients-store'
import {
  BankAccountCard,
  BankAvatar,
  ErrorMark,
  PROVIDER_NAMES,
  RailBadge,
  StepBar,
  StepState,
  formatArs,
  formatPayin,
  formatSatRate,
  formatSwapRate,
  PROVIDER_ETA,
  formatSats,
  type BankAccount,
  type Swap,
  type SwapProvider,
  type SwapQuote
} from './swap-shared'
import { RecipientInput, recipientQuery } from './recipient-input'
import { INVOICE, WalletPicker, useSwapPayment } from './swap-pay'
import {
  NetworkPicker,
  SwapDeposit,
  isUsdtNetwork,
  type SwapNetwork
} from './onchain-pay'

type Step = 'account' | 'amount' | 'review' | 'processing' | 'error'
const FLOW: Step[] = ['account', 'amount', 'review']
const ROUND_AMOUNTS = [10_000, 20_000, 50_000, 100_000, 150_000, 200_000]
const DEST_RE = /^(\d{22}|[a-zA-Z0-9.-]{6,20})$/

const errMessage = (err: unknown, fallback: string) =>
  err instanceof Error && err.message ? err.message : fallback

/**
 * BTC/USDT → ARS swap wizard, after gorilla-bank's withdraw flow:
 * account (alias lookup) → amount (live quotes; Lightning, on-chain BTC or
 * USDT) → review (order frozen; wallet picked, or the deposit QR) →
 * processing (real phases) → hands off to the tracker.
 */
export function SwapWizard({
  onDone,
  onBusyChange,
  bare
}: {
  onDone: (swapId: string) => void
  /** True while a payment is in flight — the host must not unmount it. */
  onBusyChange?: (busy: boolean) => void
  /** Drop the card chrome (border/shadow) when hosted inside a dialog. */
  bare?: boolean
}) {
  const { apiClient } = useAuth()
  const { data: settings } = useSettings()
  const aliasEnabled = settings?.integration_alias === 'true'
  const wapuEnabled = settings?.integration_wapu === 'true'

  const [step, setStep] = useState<Step>('account')
  useEffect(() => {
    onBusyChange?.(step === 'processing')
  }, [step, onBusyChange])
  const [direction, setDirection] = useState<'forward' | 'back'>('forward')
  const go = (next: Step, dir: 'forward' | 'back' = 'forward') => {
    setDirection(dir)
    setStep(next)
  }

  /* ------------------------------ account ------------------------------ */
  const [query, setQuery] = useState('')
  const [manualHolder, setManualHolder] = useState('')
  const dest = query.trim()
  const destValid = DEST_RE.test(dest)
  const lookupKey = useDebouncedValue(
    aliasEnabled && destValid ? dest : '',
    450
  )
  const [lookup, setLookup] = useState<{
    key: string
    account: BankAccount | null
    error?: string
  } | null>(null)
  useEffect(() => {
    if (!lookupKey) return
    let cancelled = false
    apiClient
      .get<BankAccount>(`/api/wallet/alias/${encodeURIComponent(lookupKey)}`)
      .then(account => {
        if (!cancelled) setLookup({ key: lookupKey, account })
      })
      .catch(err => {
        if (!cancelled) {
          const error = errMessage(err, 'Account not found')
          // A saved account stays, with a warning: dropping it would leave the
          // order without a holder on screen.
          setLookup(known =>
            known?.key === lookupKey && known.account
              ? { ...known, error }
              : { key: lookupKey, account: null, error }
          )
        }
      })
    return () => {
      cancelled = true
    }
  }, [apiClient, lookupKey])
  const lookupState =
    !aliasEnabled || !destValid
      ? null
      : lookup?.key !== dest
        ? 'loading'
        : lookup.account
          ? 'found'
          : 'missing'
  const account = lookupState === 'found' ? lookup!.account : null
  // A resolved account pays to its CVU (Bull Bitcoin needs 22 digits).
  const destination = account?.cvu || dest
  const holderName = account?.owners[0]?.name || manualHolder.trim()
  const accountReady = aliasEnabled
    ? Boolean(account)
    : destValid && holderName !== ''

  function continueFromAccount() {
    if (!accountReady) return
    if (account) {
      swapRecipients.remember({
        ...account,
        // A CBU lookup has no alias; keep the one the user typed.
        alias: account.alias ?? (/^\d{22}$/.test(dest) ? null : dest)
      })
    }
    go('amount')
  }

  /* ------------------------------- amount ------------------------------ */
  const [amount, setAmount] = useState('')
  const understood = parseArs(amount)
  const amountArs = understood ?? 0
  const quoteKey = useDebouncedValue(amountArs, 500)
  const [quoteResult, setQuoteResult] = useState<{
    amount: number
    quotes: SwapQuote[]
  } | null>(null)
  useEffect(() => {
    if (step !== 'amount' || quoteKey <= 0) return
    let cancelled = false
    apiClient
      .get<SwapQuote[]>(`/api/wallet/swaps/quote?amountArs=${quoteKey}`)
      .catch(() => [] as SwapQuote[])
      .then(quotes => {
        if (!cancelled) setQuoteResult({ amount: quoteKey, quotes })
      })
    return () => {
      cancelled = true
    }
  }, [apiClient, quoteKey, step])
  const quotes =
    quoteResult?.amount === amountArs && amountArs > 0
      ? quoteResult.quotes
      : null
  const [picked, setPicked] = useState<SwapProvider | null>(null)
  const [network, setNetwork] = useState<SwapNetwork>('lightning')
  const [payjoin, setPayjoin] = useState(false)
  const onchain = network === 'bitcoin'
  const usdt = isUsdtNetwork(network)
  /** Paid by a deposit from another wallet, not over Lightning. */
  const deposit = network !== 'lightning'

  // Wapu's USDT price for the amount, once USDT is picked. `usdt: null`
  // means the quote failed; a stale answer reads as "still loading".
  const [usdtResult, setUsdtResult] = useState<{
    key: string
    usdt: number | null
    arsPerUsdt: number | null
  } | null>(null)
  const usdtKey = `${quoteKey}|${network}`
  useEffect(() => {
    if (step !== 'amount' || !usdt || quoteKey <= 0) return
    let cancelled = false
    apiClient
      .get<{ usdt: number; arsPerUsdt: number }>(
        `/api/wallet/swaps/usdt/quote?amountArs=${quoteKey}&network=${network}`
      )
      .catch(() => ({ usdt: null, arsPerUsdt: null }))
      .then(q => {
        if (!cancelled) setUsdtResult({ key: usdtKey, ...q })
      })
    return () => {
      cancelled = true
    }
  }, [apiClient, quoteKey, step, usdt, network, usdtKey])
  const usdtQuote =
    usdt &&
    quoteKey === amountArs &&
    amountArs > 0 &&
    usdtResult?.key === usdtKey
      ? usdtResult
      : null

  function blocker(q: SwapQuote): string | null {
    if (onchain && q.provider !== 'bullbitcoin') return 'Lightning only'
    if (usdt && q.provider !== 'wapu') return 'No USDT pay-in'
    if (usdt && usdtQuote?.usdt === null) return 'Unavailable right now'
    if (q.error || q.sats == null) return 'Unavailable right now'
    if (q.minArs && amountArs < q.minArs)
      return `Minimum ${formatArs(q.minArs)}`
    if (q.provider === 'bullbitcoin' && !/^\d{22}$/.test(destination)) {
      return 'Needs a CBU/CVU'
    }
    return null
  }
  const usable = quotes?.filter(q => !blocker(q)) ?? []
  // Default to the cheapest usable provider; keep a valid manual pick.
  const provider =
    (picked && usable.find(q => q.provider === picked)?.provider) ??
    [...usable].sort((a, b) => a.sats! - b.sats!)[0]?.provider ??
    null
  const chosenQuote = usable.find(q => q.provider === provider)
  // USDT also waits for its own quote before moving on.
  const amountReady = !!chosenQuote && (!usdt || !!usdtQuote?.usdt)

  /* ------------------------------- review ------------------------------ */
  const orderKey = `${provider}|${network}|${onchain && payjoin}|${amountArs}|${destination}|${holderName}`
  const [order, setOrder] = useState<{
    key: string
    swap: Swap | null
    deadline?: number | null
    error?: string
  } | null>(null)
  const ordering = useRef(false)
  useEffect(() => {
    // Back-and-forth with unchanged inputs reuses the frozen order, also while
    // it is on its way. One for other inputs waits for that answer.
    if (step !== 'review' || !provider || ordering.current) return
    if (order?.key === orderKey) return
    ordering.current = true
    const base = {
      amountArs,
      destination,
      holderName: holderName || undefined
    }
    ;(usdt
      ? apiClient.post<Swap>('/api/wallet/swaps/usdt', { ...base, network })
      : onchain
        ? apiClient.post<Swap>('/api/wallet/swaps/onchain', {
            ...base,
            payjoin
          })
        : apiClient.post<Swap>('/api/wallet/swaps', { ...base, provider })
    )
      .then(
        swap => ({
          key: orderKey,
          swap,
          deadline: deadlineOnArrival(swap)
        }),
        err => ({
          key: orderKey,
          swap: null,
          error: errMessage(err, 'Could not create the order')
        })
      )
      .then(answer => {
        ordering.current = false
        setOrder(answer)
      })
    // The order is frozen once per (provider, amount, destination); clearing
    // it asks for a new one.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, orderKey, order])
  const currentOrder = order?.key === orderKey ? order : null
  const swap = currentOrder?.swap ?? null
  const expired = useExpired(currentOrder?.deadline)
  const review = (dir?: 'back') => {
    if (expired) setOrder(null)
    go('review', dir)
  }

  // Only a Lightning order is paid from a wallet here.
  const payment = useSwapPayment(deposit ? null : swap)

  /* ----------------------------- processing ---------------------------- */
  const [phase, setPhase] = useState(0)
  const [failure, setFailure] = useState<string | null>(null)
  const [unconfirmed, setUnconfirmed] = useState(false)
  const sending = useRef(false)
  const PHASES = [
    `Order locked with ${provider ? PROVIDER_NAMES[provider] : 'provider'}`,
    `Connecting to ${payment.payerName}`,
    swap ? `Paying ${formatSats(swap.amountSats)} over Lightning` : 'Paying',
    'Confirming the payment'
  ]

  async function checkUnresolved(unresolved: UnresolvedPayment) {
    try {
      const paid = await payment.checkUnresolved(unresolved)
      // The order that was paid: an earlier one to this account, maybe.
      if (paid) onDone(unresolved.orderId!)
      else {
        setUnconfirmed(false)
        setFailure(en.shared.unresolvedPayment.notPaid)
      }
    } catch (err) {
      toast.error(errMessage(err, 'Could not check the payment'))
    }
  }

  async function send(again: string[] = []) {
    if (!swap || !payment.canPay || sending.current) return
    sending.current = true
    setFailure(null)
    go('processing')
    try {
      await payment.pay(swap, setPhase, again)
      setPhase(4)
      onDone(swap.id)
    } catch (err) {
      if (err instanceof InvoicePaidError) {
        toast.success(err.message)
        onDone(swap.id)
        return
      }
      setUnconfirmed(err instanceof PaymentUnconfirmedError)
      setFailure(errMessage(err, 'The payment did not go through'))
      go('error')
    } finally {
      sending.current = false
    }
  }

  /* -------------------------------- view ------------------------------- */
  const holderWarning = account && lookup?.error && (
    <Alert variant="warning" className="animate-fade text-sm">
      <AlertCircle className="size-4" aria-hidden />
      <p>
        We could not check who holds this account now ({lookup.error}). The
        holder shown is the one saved on this device.
      </p>
    </Alert>
  )
  const flowIndex = FLOW.indexOf(step)
  // A step slides in from the side it comes from: transform and opacity.
  const stepAnim = cn(
    'animate-in fade-in duration-300 ease-out',
    direction === 'forward' ? 'slide-in-from-right-6' : 'slide-in-from-left-6'
  )

  return (
    <section
      className={cn(
        'flex flex-col overflow-hidden',
        !bare && 'lw-card rounded-3xl'
      )}
    >
      {flowIndex >= 0 && (
        <header
          className={cn(
            'flex flex-col gap-3.5 border-b border-white/7 px-6 pb-5 pt-6',
            bare && 'pr-14'
          )}
        >
          <div className="flex items-center justify-between gap-3">
            <span className="lw-label">
              Step {flowIndex + 1} of {FLOW.length}
            </span>
            <span className="text-xs font-medium text-muted-foreground">
              {step === 'account'
                ? 'Recipient'
                : step === 'amount'
                  ? 'Amount'
                  : 'Review & send'}
            </span>
          </div>
          <StepBar active={flowIndex} total={FLOW.length} />
        </header>
      )}

      <div className="min-h-[380px] px-6 py-6">
        {step === 'account' && (
          <div key="account" className={cn('flex flex-col gap-5', stepAnim)}>
            <div className="flex flex-col gap-1.5">
              <h2 className="text-2xl font-extrabold tracking-tight">
                Who are you paying?
              </h2>
              <p className="text-sm text-muted-foreground">
                Enter their bank alias, CBU or CVU.
              </p>
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor="swap-alias">Alias, CBU or CVU</Label>
              <RecipientInput
                value={query}
                onChange={setQuery}
                onPick={r => {
                  // A saved account is already verified: use it and move on
                  // (like Continue). The debounced lookup still re-checks it
                  // against the alias API in the background.
                  const q = recipientQuery(r)
                  setQuery(q)
                  setLookup({ key: q, account: r })
                  swapRecipients.remember(r)
                  go('amount')
                }}
                onSubmit={continueFromAccount}
                invalid={dest !== '' && !destValid}
              />
              {dest !== '' && !destValid && (
                <p className="flex items-start gap-1.5 text-xs leading-relaxed text-danger">
                  <AlertCircle
                    className="mt-px size-3.5 shrink-0"
                    aria-hidden
                  />
                  A CBU/CVU has 22 digits; an alias has 6–20 letters, numbers,
                  dots or hyphens.
                </p>
              )}
            </div>

            {lookupState === 'loading' && (
              <div className="flex items-center gap-3 rounded-2xl border border-border px-4 py-3.5">
                <Skeleton className="size-12 rounded-full" />
                <div className="flex flex-1 flex-col gap-2">
                  <Skeleton className="h-4 w-2/3" />
                  <Skeleton className="h-3 w-1/2" />
                </div>
              </div>
            )}
            {lookupState === 'found' && account && (
              <BankAccountCard account={account} />
            )}
            {holderWarning}
            {lookupState === 'missing' && (
              <Alert variant="destructive" className="animate-fade text-sm">
                <AlertCircle className="size-4" aria-hidden />
                <p>{lookup?.error ?? 'Account not found'}</p>
              </Alert>
            )}
            {!aliasEnabled && (
              <div className="flex flex-col gap-2">
                <Label htmlFor="swap-holder">Account holder</Label>
                <Input
                  id="swap-holder"
                  value={manualHolder}
                  onChange={e => setManualHolder(e.target.value)}
                />
              </div>
            )}
          </div>
        )}

        {step === 'amount' && (
          <div key="amount" className={cn('flex flex-col gap-6', stepAnim)}>
            {account ? (
              <BankAccountCard account={account} compact />
            ) : (
              <p className="text-sm text-muted-foreground">
                To{' '}
                <span className="font-medium text-foreground">
                  {holderName}
                </span>{' '}
                · <span className="font-mono">{destination}</span>
              </p>
            )}
            {holderWarning}
            <div className="flex flex-col gap-1.5">
              <h2 className="text-2xl font-extrabold tracking-tight">
                How many pesos?
              </h2>
              <p className="text-sm text-muted-foreground">
                The exact {usdt ? 'USDT amount is' : 'sats are'} locked on the
                next step.
              </p>
            </div>
            {/* The amount, then its currency: "50000 ARS". */}
            <div className="relative">
              <Input
                autoFocus
                inputMode="decimal"
                placeholder="0"
                aria-label="Amount in ARS"
                value={amount}
                onChange={e => setAmount(e.target.value)}
                aria-invalid={amount.trim() !== '' && understood === null}
                aria-describedby="swap-amount-hint"
                className="lw-balance h-[72px] px-16 text-center text-4xl font-semibold"
              />
              <span className="pointer-events-none absolute right-5 top-1/2 -translate-y-1/2 text-sm font-medium text-muted-foreground">
                ARS
              </span>
            </div>
            <AmountHint
              id="swap-amount-hint"
              text={amount}
              understood={understood === null ? null : formatArs(understood)}
              error={ARS_UNCLEAR}
            />
            <div className="-mt-2 grid grid-cols-3 gap-2">
              {ROUND_AMOUNTS.map(n => (
                <button
                  key={n}
                  type="button"
                  onClick={() => setAmount(String(n))}
                  aria-pressed={amountArs === n}
                  className={cn(
                    'h-11 rounded-pill text-sm font-semibold tabular-nums transition-[transform,translate,scale,rotate,background-color,color] active:scale-[0.96] active:duration-80',
                    amountArs === n
                      ? 'bg-primary/16 text-tone-light inset-ring inset-ring-primary/55'
                      : 'bg-white/5 text-muted-foreground inset-ring inset-ring-input hover:bg-white/10 hover:text-foreground'
                  )}
                >
                  {n.toLocaleString('es-AR')}
                </button>
              ))}
            </div>

            {amountArs > 0 && (
              <NetworkPicker
                network={network}
                onNetwork={setNetwork}
                payjoin={payjoin}
                onPayjoin={setPayjoin}
                usdt={wapuEnabled}
              />
            )}

            {amountArs > 0 && (
              <div className="flex animate-fade flex-col gap-2.5">
                <Label className="mb-0.5">Provider</Label>
                {!quotes &&
                  [0, 1].map(i => (
                    <Skeleton key={i} className="h-[68px] w-full rounded-2xl" />
                  ))}
                {quotes?.length === 0 && (
                  <p className="text-sm text-muted-foreground">
                    No provider is available right now.
                  </p>
                )}
                {quotes?.map(q => {
                  const why = blocker(q)
                  const active = provider === q.provider
                  // A USDT order is priced by Wapu's USDT quote, not sats.
                  const usdtPrice = usdt && q.provider === 'wapu'
                  return (
                    <button
                      key={q.provider}
                      type="button"
                      disabled={why !== null}
                      aria-pressed={active}
                      onClick={() => setPicked(q.provider)}
                      // The kit's radio card: a lit tile, the tone when picked.
                      className={cn(
                        'group flex min-h-[68px] w-full animate-fade items-center justify-between gap-3 rounded-2xl px-4 py-3 text-left transition-[transform,translate,scale,rotate,opacity] active:scale-[0.98] active:duration-80 disabled:cursor-not-allowed disabled:active:scale-100',
                        active ? 'lw-tint' : 'lw-card'
                      )}
                    >
                      <span className="flex min-w-0 flex-col gap-1">
                        <span className="block text-[15px] font-semibold leading-tight group-disabled:text-muted-foreground">
                          {PROVIDER_NAMES[q.provider]}
                        </span>
                        <span className="block text-xs tabular-nums text-muted-foreground group-disabled:text-subtle">
                          {why ??
                            [
                              usdtPrice
                                ? usdtQuote?.arsPerUsdt
                                  ? `1 USDT = ${formatArs(usdtQuote.arsPerUsdt)}`
                                  : 'Quoting USDT…'
                                : q.arsPerBtc
                                  ? formatSatRate(q.arsPerBtc / 1e8)
                                  : null,
                              PROVIDER_ETA[q.provider] &&
                                `arrives in ${PROVIDER_ETA[q.provider]}`
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                        </span>
                      </span>
                      {q.sats != null &&
                        !why &&
                        (!usdtPrice || usdtQuote?.usdt) && (
                          <span className="flex shrink-0 flex-col gap-1 text-right">
                            <span className="block text-[15px] font-semibold leading-tight tabular-nums">
                              ≈{' '}
                              {usdtPrice
                                ? `${usdtQuote!.usdt} USDT`
                                : formatSats(q.sats)}
                            </span>
                            <span className="block text-xs text-muted-foreground">
                              you pay
                            </span>
                          </span>
                        )}
                    </button>
                  )
                })}
              </div>
            )}
          </div>
        )}

        {step === 'review' && (
          <div key="review" className={cn('flex flex-col gap-5', stepAnim)}>
            <div className="flex flex-col gap-1.5">
              <h2 className="text-2xl font-extrabold tracking-tight">
                Review & send
              </h2>
              <p className="text-sm text-muted-foreground">
                {provider && PROVIDER_NAMES[provider]} converts your{' '}
                {usdt ? 'USDT' : 'sats'} and wires the pesos
                {deposit && ' once your deposit is seen'}.
              </p>
            </div>

            {!currentOrder && (
              <div className="lw-inset flex flex-col gap-3 rounded-2xl p-4">
                {/* The spinner is the one moving thing; the bars stay still. */}
                <p className="flex items-center gap-2 text-sm text-muted-foreground">
                  <Spinner size={16} /> Locking the rate with{' '}
                  {provider && PROVIDER_NAMES[provider]}…
                </p>
                <Skeleton className="h-4 w-full animate-none" />
                <Skeleton className="h-4 w-4/5 animate-none" />
                <Skeleton className="h-4 w-3/5 animate-none" />
              </div>
            )}

            {currentOrder?.error && (
              <Alert
                variant="destructive"
                className="flex animate-fade flex-col items-start gap-3 p-4 text-sm"
              >
                <p className="flex items-start gap-2.5">
                  <AlertCircle
                    className="mt-0.5 size-4 shrink-0 text-danger"
                    aria-hidden
                  />
                  {currentOrder.error}
                </p>
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => setOrder(null)}
                >
                  Try again
                </Button>
              </Alert>
            )}

            {swap && (
              <div className="animate-pop">
                <div className="lw-inset rounded-2xl p-4">
                  <div className="flex items-center gap-3">
                    {account ? (
                      <BankAvatar account={account} className="size-10" />
                    ) : null}
                    <div className="min-w-0">
                      <p className="truncate text-[15px] font-semibold">
                        {swap.holderName ?? 'Recipient'}
                      </p>
                      <p className="truncate font-mono text-xs text-muted-foreground">
                        {swap.destination}
                      </p>
                    </div>
                  </div>
                  <dl className="mt-4 flex flex-col gap-2.5 border-t border-white/7 pt-4 text-sm">
                    <Row
                      label="They receive"
                      value={formatArs(swap.amountArs)}
                      strong
                    />
                    <Row label="You pay" value={formatPayin(swap)} strong />
                    <Row
                      label={
                        swap.amountUsdt != null ? 'Rate' : 'Rate (sats/ARS)'
                      }
                      value={formatSwapRate(swap)}
                    />
                    <Row
                      label="Provider"
                      value={PROVIDER_NAMES[swap.provider]}
                    />
                    <Row
                      label="Paid via"
                      value={<RailBadge network={swap.network} />}
                    />
                    {PROVIDER_ETA[swap.provider] && (
                      <Row
                        label="Estimated arrival"
                        value={PROVIDER_ETA[swap.provider]!}
                      />
                    )}
                  </dl>
                </div>
                {swap.expiresAt && !expired && (
                  <p className="mt-3 flex items-center gap-1.5 text-xs tabular-nums text-subtle">
                    <Lock className="size-3" aria-hidden /> Rate locked until{' '}
                    {new Date(swap.expiresAt).toLocaleTimeString([], {
                      hour: '2-digit',
                      minute: '2-digit'
                    })}
                  </p>
                )}
              </div>
            )}

            {holderWarning}

            {expired ? (
              <Alert
                variant="warning"
                className="flex animate-fade flex-col items-start gap-3 p-4 text-sm"
              >
                <p className="flex items-start gap-2.5">
                  <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden />
                  This order has expired. Get a new one to pay at the current
                  rate.
                </p>
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => setOrder(null)}
                >
                  New order
                </Button>
              </Alert>
            ) : deposit ? (
              swap && <SwapDeposit swap={swap} />
            ) : (
              <WalletPicker payment={payment} bolt11={swap?.bolt11} />
            )}
          </div>
        )}

        {step === 'processing' && (
          <div
            key="processing"
            className={cn('flex flex-col gap-6 py-2', stepAnim)}
          >
            <div className="flex items-center gap-3">
              <span className="flex size-11 shrink-0 items-center justify-center rounded-full bg-primary/14 text-tone-light">
                <Zap className="size-5" aria-hidden />
              </span>
              <div className="flex flex-col gap-1">
                <p className="text-lg font-semibold leading-tight">
                  Sending with {provider && PROVIDER_NAMES[provider]}
                </p>
                <p className="text-[13px] text-muted-foreground">
                  Keep this page open.
                </p>
              </div>
            </div>
            <div className="h-2 w-full overflow-hidden rounded-pill bg-white/8">
              {/* Grows by transform (scaleX), never by width. */}
              <div
                className="h-full origin-left rounded-pill bg-primary transition-transform duration-300 ease-out"
                style={{
                  transform: `scaleX(${Math.min(phase + 1, PHASES.length) / PHASES.length})`
                }}
              />
            </div>
            <ol className="stagger-in flex flex-col gap-3.5">
              {PHASES.map((label, i) => (
                <li key={label} className="flex items-center gap-3 text-sm">
                  <StepState
                    state={
                      i < phase ? 'done' : i === phase ? 'active' : 'pending'
                    }
                  />
                  <span
                    className={cn(
                      i === phase
                        ? 'font-semibold'
                        : i < phase
                          ? 'text-muted-foreground'
                          : 'text-subtle'
                    )}
                  >
                    {label}
                  </span>
                </li>
              ))}
            </ol>
          </div>
        )}

        {step === 'error' && (
          <div
            key="error"
            className={cn(
              'flex flex-col items-center py-4 text-center',
              stepAnim
            )}
          >
            <ErrorMark />
            <h2 className="mt-5 text-2xl font-extrabold tracking-tight">
              {payment.unresolved || unconfirmed
                ? 'Payment not confirmed.'
                : 'Payment failed.'}
            </h2>
            {payment.unresolved ? (
              <div className="mt-5 w-full text-left">
                <UnresolvedPaymentNotice
                  payment={payment.unresolved}
                  onCheck={() => checkUnresolved(payment.unresolved!)}
                  // An expired order cannot be paid: "New order" goes on.
                  onPayAgain={expired ? undefined : send}
                  payAgainDisabled={!payment.canPay}
                  onDismiss={shown => {
                    payment.dismiss(shown)
                    review('back')
                  }}
                />
              </div>
            ) : (
              <>
                <p className="mt-3 max-w-sm text-sm text-danger">{failure}</p>
                {!unconfirmed && (
                  <p className="mt-2 max-w-sm text-xs leading-relaxed text-muted-foreground">
                    Lightning payments can&apos;t go through twice, so it&apos;s
                    safe to retry. If you&apos;re unsure, check the swap status
                    first.
                  </p>
                )}
              </>
            )}
          </div>
        )}
      </div>

      {step !== 'processing' && (
        <footer className="flex gap-2.5 border-t border-white/7 px-6 py-5">
          {step === 'account' && (
            <Button
              className="flex-1"
              disabled={!accountReady}
              onClick={continueFromAccount}
            >
              Continue
            </Button>
          )}
          {step === 'amount' && (
            <>
              <BackButton onClick={() => go('account', 'back')} />
              <Button
                className="flex-1"
                disabled={!amountReady}
                onClick={() => review()}
              >
                Review
              </Button>
            </>
          )}
          {step === 'review' && (
            <>
              <BackButton onClick={() => go('amount', 'back')} />
              {deposit || payment.method === INVOICE ? (
                // Paid from elsewhere (invoice QR or a deposit): hand off to
                // the tracker, which keeps the QR up until the provider sees
                // the payment.
                <Button
                  className="flex-1"
                  disabled={!swap}
                  onClick={() => swap && onDone(swap.id)}
                >
                  {deposit ? 'I’ve sent it' : 'Track order'}
                </Button>
              ) : (
                <Button
                  className="flex-1"
                  disabled={!swap || expired || !payment.canPay}
                  onClick={() => send()}
                >
                  <Zap />
                  {swap ? `Send ${formatSats(swap.amountSats)}` : 'Send'}
                </Button>
              )}
            </>
          )}
          {step === 'error' && (
            <>
              {swap && (
                <Button
                  variant="secondary"
                  className="flex-1"
                  onClick={() => onDone(swap.id)}
                >
                  Check status
                </Button>
              )}
              {(expired || !payment.unresolved) && (
                <Button className="flex-1" onClick={() => review('back')}>
                  {expired ? 'New order' : 'Try again'}
                </Button>
              )}
            </>
          )}
        </footer>
      )}
    </section>
  )
}

function BackButton({ onClick }: { onClick: () => void }) {
  return (
    <Button variant="secondary" onClick={onClick}>
      <ArrowLeft />
      Back
    </Button>
  )
}

function Row({
  label,
  value,
  strong
}: {
  label: string
  value: React.ReactNode
  strong?: boolean
}) {
  return (
    <div className="flex items-center justify-between gap-4">
      <dt className="text-muted-foreground">{label}</dt>
      <dd
        className={cn(
          'text-right tabular-nums',
          strong ? 'text-base font-semibold' : 'font-medium'
        )}
      >
        {value}
      </dd>
    </div>
  )
}
