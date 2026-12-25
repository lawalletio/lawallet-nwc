'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { ArrowRight, Check, CircleAlert } from 'lucide-react'
import { toast } from 'sonner'
import { invalidateApiPath, useApi } from '@/lib/client/hooks/use-api'
import { resolvePayingWallet, resolveUserNwc } from '@/lib/client/wallet-nwc'
import { useUnresolvedPayments } from '@/lib/client/hooks/use-unresolved-payment'
import { useAuth } from '@/components/admin/auth-context'
import {
  useSendFlow,
  sendActions,
  type ResolvedRecipient
} from '@/lib/client/wallet-flow-store'
import {
  contactsActions,
  useContacts,
  type Contact
} from '@/lib/client/contacts-store'
import { getDomainAvatarUrl } from '@/lib/client/lightning-address-suggestions'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { SwipeButton } from '@/components/ui/swipe-button'
import {
  payQuotedInvoice,
  quotePayment,
  type PaymentQuote
} from '@/lib/client/nwc'
import { destinationKey, type PayResult } from '@/lib/client/nwc/pay'
import type { UnresolvedPayment } from '@/lib/client/nwc/unresolved-payments'
import { paymentHashFromBolt11 } from '@/lib/client/payment-receipt'
import { rememberPaymentDestination } from '@/lib/client/payment-destinations'
import { useActiveCurrencies } from '@/lib/client/currencies-store'
import {
  convertSats,
  useYadioRates,
  type BtcRates
} from '@/lib/client/use-yadio-ticker'
import { cn } from '@/lib/utils'
import { useT, type Dict } from '@/lib/client/i18n'
import { errorText, nwcErrorText } from '@/lib/client/i18n/errors'
import { UnresolvedPaymentNotice } from '@/components/shared/unresolved-payment-notice'
import { initialsFor } from '@/components/wallet/shared/lightning-address-input'

interface UserMeResponse {
  effectiveNwcString: string | null
  nwcString: string
  walletId?: string | null
}

interface RecipientPreviewDetails {
  displayName: string
  subtitle: string
  avatarUrl: string | null
}

type QuoteState =
  | { key: string; status: 'ready'; quote: PaymentQuote }
  | { key: string; status: 'error'; message: string }

type CurrentQuoteState =
  | { status: 'loading' }
  | { status: 'ready'; quote: PaymentQuote }
  | { status: 'error'; message: string }

export function SendPreviewStep() {
  const router = useRouter()
  const t = useT()
  const flow = useSendFlow()
  const contacts = useContacts()
  const activeCurrencies = useActiveCurrencies()
  const { rates } = useYadioRates()
  const { apiClient } = useAuth()
  const { data: me } = useApi<UserMeResponse>('/api/users/me')
  const effectiveNwc = resolveUserNwc(me)
  const [paying, setPaying] = useState(false)
  const { account, to, check, dismiss } = useUnresolvedPayments()
  const [hydratedContact, setHydratedContact] = useState<Contact | null>(null)
  const [quoteState, setQuoteState] = useState<QuoteState | null>(null)
  const lightningAddress = getLightningAddress(flow.recipient)
  const quoteKey =
    flow.recipient && flow.amountSats !== null
      ? [
          flow.recipient.raw,
          flow.recipient.destination.kind,
          flow.amountSats,
          flow.comment
        ].join('|')
      : null
  const savedContact = useMemo(() => {
    if (!lightningAddress) return null
    return (
      contacts.find(contact => contact.lightningAddress === lightningAddress) ??
      null
    )
  }, [contacts, lightningAddress])
  const hydratedContactForRecipient =
    hydratedContact?.lightningAddress === lightningAddress
      ? hydratedContact
      : null
  const recipientDetails = useMemo(
    () =>
      buildRecipientDetails(
        flow.recipient,
        hydratedContactForRecipient ?? savedContact,
        t
      ),
    [flow.recipient, hydratedContactForRecipient, savedContact, t]
  )
  const currentQuote = useMemo<CurrentQuoteState>(() => {
    if (!quoteKey || quoteState?.key !== quoteKey) {
      return { status: 'loading' }
    }
    if (quoteState.status === 'ready') {
      return { status: 'ready', quote: quoteState.quote }
    }
    return { status: 'error', message: quoteState.message }
  }, [quoteKey, quoteState])

  // While this screen is paying, the record is its own payment.
  const unresolved = paying
    ? null
    : to(
        flow.recipient && destinationKey(flow.recipient.destination),
        currentQuote.status === 'ready'
          ? paymentHashFromBolt11(currentQuote.quote.paymentRequest)
          : null
      )

  useEffect(() => {
    if (!flow.recipient || flow.amountSats === null) {
      router.replace('/wallet/send')
    }
  }, [flow.recipient, flow.amountSats, router])

  // Enter mirrors the pay button for keyboard users. Ref keeps the
  // listener subscribed once while always calling the latest confirm.
  const confirmRef = useRef<() => void>(() => {})

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Enter') return
      if (event.metaKey || event.ctrlKey || event.altKey) return
      const target = event.target as HTMLElement | null
      // Focused buttons/links fire their own click on Enter.
      if (target?.closest('button, a')) return
      event.preventDefault()
      confirmRef.current()
    }

    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  useEffect(() => {
    if (!lightningAddress || flow.recipient?.destination.kind !== 'lnurl-pay') {
      return
    }

    let cancelled = false

    void contactsActions.hydrateNip05Profile(lightningAddress).then(contact => {
      if (!cancelled) setHydratedContact(contact)
    })

    return () => {
      cancelled = true
    }
  }, [flow.recipient, lightningAddress])

  useEffect(() => {
    if (!quoteKey || !flow.recipient || flow.amountSats === null) return

    let cancelled = false

    void quotePayment(
      flow.recipient.destination,
      flow.amountSats,
      flow.comment || undefined
    ).then(
      quote => {
        if (!cancelled) setQuoteState({ key: quoteKey, status: 'ready', quote })
      },
      err => {
        const message = errorText(t, err, t.send.preview.quoteFailed)
        if (!cancelled)
          setQuoteState({ key: quoteKey, status: 'error', message })
      }
    )

    return () => {
      cancelled = true
    }
  }, [quoteKey, flow.recipient, flow.amountSats, flow.comment, t])

  const typedNote = flow.comment.trim()
  const acceptedNote =
    currentQuote.status === 'ready'
      ? currentQuote.quote.comment
      : typedNote || null
  const noteOmitted =
    currentQuote.status === 'ready' &&
    typedNote.length > 0 &&
    !currentQuote.quote.comment
  const recipientLabel =
    recipientDetails?.displayName ??
    flow.recipient?.profile?.name ??
    flow.recipient?.raw ??
    ''
  const canPay = Boolean(
    effectiveNwc && currentQuote.status === 'ready' && !paying
  )
  const paymentButtonLabel =
    currentQuote.status === 'ready'
      ? t.send.preview.pay(currentQuote.quote.amountSats.toLocaleString())
      : currentQuote.status === 'error'
        ? t.send.preview.quoteUnavailable
        : t.send.preview.quotingPayment

  function showReceipt(
    result: PayResult,
    paid: {
      amountSats: number
      paymentHash: string | null
      comment: string | null
      settledAt: number
    }
  ) {
    if (lightningAddress) {
      rememberPaymentDestination(paid.paymentHash, {
        address: lightningAddress,
        name: recipientDetails?.displayName || null,
        avatarUrl: recipientDetails?.avatarUrl ?? null,
        comment: paid.comment
      })
    }
    sendActions.setResult({
      ...result,
      ...paid,
      recipient: recipientLabel,
      destination: destinationForReceipt(flow.recipient)
    })
    router.replace('/wallet/send/summary')
  }

  async function checkUnresolved(payment: UnresolvedPayment) {
    try {
      const paid = await check(payment)
      if (!paid) {
        sendActions.setError(null)
        toast.success(t.shared.unresolvedPayment.notPaid)
        return
      }
      // The receipt is of that payment: its note was not kept.
      showReceipt(paid, {
        amountSats: payment.amountSats ?? flow.amountSats!,
        paymentHash: payment.id,
        comment: null,
        settledAt: payment.sentAt
      })
    } catch (err) {
      toast.error(nwcErrorText(t, err))
    }
  }

  async function confirm(again = false) {
    if (paying || !flow.recipient) return
    if (currentQuote.status !== 'ready') {
      toast.error(
        currentQuote.status === 'error'
          ? currentQuote.message
          : t.send.preview.preparingQuote
      )
      return
    }
    setPaying(true)
    try {
      const { nwc, walletId } = await resolvePayingWallet(
        () => apiClient.get<UserMeResponse>('/api/users/me'),
        me
      )
      invalidateApiPath('/api/users/me')
      if (!nwc) {
        toast.error(t.send.preview.noWallet)
        setPaying(false)
        return
      }
      const result = await payQuotedInvoice(nwc, currentQuote.quote, {
        account,
        destination: destinationKey(flow.recipient.destination),
        walletId,
        again
      })
      showReceipt(result, {
        amountSats: flow.amountSats!,
        paymentHash: paymentHashFromBolt11(currentQuote.quote.paymentRequest),
        comment: currentQuote.quote.comment,
        settledAt: Date.now()
      })
    } catch (err) {
      const message = nwcErrorText(t, err, t.send.preview.paymentFailed)
      sendActions.setError(message)
      toast.error(message)
      setPaying(false)
    }
  }

  useEffect(() => {
    confirmRef.current = () => {
      if (!canPay || unresolved) return
      void confirm()
    }
  })

  if (!flow.recipient || flow.amountSats === null) return null

  const quotedSats =
    currentQuote.status === 'ready'
      ? currentQuote.quote.amountSats
      : flow.amountSats
  const fiatCurrencies = activeCurrencies.filter(
    currency => currency.code !== 'SAT'
  )
  const kindLabel = labelForKind(flow.recipient.destination.kind, t)

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden px-4">
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-y-contain pb-4 scrollbar-gutter-stable">
        <section className="flex flex-col items-center gap-3 px-2 pb-4 pt-6 text-center">
          <span className="lw-label">{t.send.preview.sending}</span>
          <div className="flex items-baseline gap-2">
            <span className="lw-balance text-6xl text-foreground">
              {flow.amountSats.toLocaleString()}
            </span>
            <span className="text-xl font-medium text-muted-foreground">
              sats
            </span>
          </div>
          {fiatCurrencies.length > 0 && (
            <p className="flex flex-wrap items-center justify-center gap-x-2 gap-y-1 text-[15px] tabular-nums text-muted-foreground">
              <span className="sr-only">{t.send.preview.equivalents}</span>
              {fiatCurrencies.map((currency, index) => (
                <span key={currency.code} className="whitespace-nowrap">
                  {index === 0 ? '≈ ' : '· '}
                  {formatEquivalent(quotedSats, currency.code, rates)}{' '}
                  {currency.code}
                </span>
              ))}
            </p>
          )}
        </section>

        <section className="lw-card rounded-3xl px-4 py-1">
          {recipientDetails ? (
            <div className="flex items-center gap-3 py-3">
              <Avatar className="size-12 bg-white/8">
                {recipientDetails.avatarUrl && (
                  <AvatarImage
                    src={recipientDetails.avatarUrl}
                    alt=""
                    className="object-cover"
                  />
                )}
                <AvatarFallback>
                  {initialsFor(recipientDetails.displayName)}
                </AvatarFallback>
              </Avatar>

              <div className="min-w-0 flex-1">
                <p className="lw-label">{t.send.to}</p>
                <p className="mt-1.5 truncate text-lg font-semibold leading-tight text-foreground">
                  {recipientDetails.displayName}
                </p>
                <p className="truncate text-[13px] text-subtle">
                  {recipientDetails.subtitle}
                </p>
              </div>
            </div>
          ) : (
            <DetailRow label={t.send.to} value={recipientLabel} />
          )}
          <DetailRow label={t.send.preview.type} value={kindLabel} />
          <PaymentNote comment={acceptedNote} omitted={noteOmitted} />
        </section>

        <PaymentQuotePanel amountSats={flow.amountSats} state={currentQuote} />

        {flow.error && !unresolved && (
          <p
            role="alert"
            className="flex items-start justify-center gap-2 px-2 text-sm text-danger"
          >
            <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
            <span>{flow.error}</span>
          </p>
        )}
      </div>

      <div className="-mx-4 shrink-0 border-t px-4 pb-[calc(1rem+env(safe-area-inset-bottom))] pt-3 lw-hairline sm:border-t-0">
        {unresolved ? (
          <UnresolvedPaymentNotice
            payment={unresolved}
            labels={t.shared.unresolvedPayment}
            onCheck={() => checkUnresolved(unresolved)}
            onPayAgain={() => confirm(true)}
            payAgainDisabled={!canPay}
            onDismiss={() => {
              dismiss(unresolved)
              sendActions.setError(null)
            }}
          />
        ) : (
          <>
            <SwipeButton
              className="sm:hidden"
              label={
                currentQuote.status === 'loading'
                  ? t.send.preview.quotingPayment
                  : t.send.preview.swipeToPay
              }
              activeLabel={t.send.preview.releaseToConfirm}
              loadingLabel={t.send.preview.paying}
              onConfirm={() => confirm()}
              disabled={!canPay}
            />

            <Button
              type="button"
              size="lg"
              onClick={() => confirm()}
              disabled={!canPay}
              className="relative hidden w-full overflow-hidden sm:inline-flex"
            >
              <span
                className={cn(
                  'flex items-center gap-2 transition-opacity duration-200',
                  paying ? 'opacity-0' : 'opacity-100'
                )}
              >
                {paymentButtonLabel}
                {currentQuote.status === 'ready' && <ArrowRight />}
              </span>
              <span
                className={cn(
                  'absolute inset-0 flex items-center justify-center gap-2 transition-opacity duration-200',
                  paying ? 'opacity-100' : 'opacity-0'
                )}
              >
                {paying && <Spinner size={16} className="text-current" />}
                {t.send.preview.paying}
              </span>
            </Button>
          </>
        )}
      </div>
    </div>
  )
}

function PaymentQuotePanel({
  amountSats,
  state
}: {
  amountSats: number
  state: CurrentQuoteState
}) {
  const t = useT()
  const quotedAmount =
    state.status === 'ready' ? state.quote.amountSats : amountSats
  const feeSats = state.status === 'ready' ? state.quote.feeSats : null
  const totalSats = quotedAmount + (feeSats ?? 0)
  const feeText =
    state.status === 'loading'
      ? t.send.preview.feeQuoting
      : state.status === 'error'
        ? t.send.preview.feeUnavailable
        : feeSats === null
          ? t.send.preview.feeNotQuoted
          : t.common.sats(feeSats.toLocaleString())
  const totalText =
    state.status === 'ready' && feeSats !== null
      ? t.common.sats(totalSats.toLocaleString())
      : t.send.preview.plusFee(quotedAmount.toLocaleString())

  return (
    <section className="lw-card rounded-3xl px-4 pb-1 pt-4">
      <div className="flex items-start justify-between gap-3 pb-2">
        <div>
          <p className="lw-label">{t.send.preview.quote}</p>
          <p className="mt-2 text-sm text-muted-foreground">
            {t.send.preview.beforeSending}
          </p>
        </div>
        <QuoteStatus state={state} />
      </div>

      <QuoteLine
        label={t.send.preview.amount}
        value={t.common.sats(quotedAmount.toLocaleString())}
      />
      <QuoteLine
        label={t.send.networkFee}
        value={feeText}
        muted={feeSats === null}
      />
      <QuoteLine label={t.send.preview.total} value={totalText} strong />

      {state.status === 'ready' && state.quote.feeSats === null && (
        <p className="border-t py-3 text-xs leading-relaxed text-subtle lw-hairline">
          {t.send.preview.feeQuoteUnavailable}
        </p>
      )}
      {state.status === 'error' && (
        <p
          role="alert"
          className="flex items-start gap-1.5 border-t py-3 text-[13px] leading-relaxed text-danger lw-hairline"
        >
          <CircleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          <span>{state.message}</span>
        </p>
      )}
    </section>
  )
}

function QuoteStatus({ state }: { state: CurrentQuoteState }) {
  const t = useT()
  if (state.status === 'loading') {
    return (
      <Badge variant="secondary">
        <Spinner size={12} className="text-current" />
        {t.send.preview.statusQuoting}
      </Badge>
    )
  }

  if (state.status === 'error') {
    return (
      <Badge variant="destructive">
        <CircleAlert className="size-3" aria-hidden />
        {t.send.preview.statusFailed}
      </Badge>
    )
  }

  return (
    <Badge variant="success" className="animate-fade">
      <Check className="size-3" aria-hidden />
      {t.send.preview.statusReady}
    </Badge>
  )
}

function QuoteLine({
  label,
  muted = false,
  strong = false,
  value
}: {
  label: string
  muted?: boolean
  strong?: boolean
  value: string
}) {
  return (
    <div className="flex items-center justify-between gap-3 border-t py-3 text-[15px] lw-hairline first:border-t-0">
      <span className="text-muted-foreground">{label}</span>
      <span
        className={cn(
          'max-w-[64%] truncate text-right font-medium tabular-nums',
          muted ? 'text-muted-foreground' : 'text-foreground',
          strong && 'text-base font-semibold'
        )}
      >
        {value}
      </span>
    </div>
  )
}

function PaymentNote({
  comment,
  omitted
}: {
  comment: string | null
  omitted: boolean
}) {
  const t = useT()
  if (!comment && !omitted) return null
  return comment ? (
    <DetailRow label={t.send.note} value={comment} />
  ) : (
    <p className="border-t py-3 text-xs leading-relaxed text-subtle lw-hairline">
      {t.send.preview.noteOmitted}
    </p>
  )
}

function DetailRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-start justify-between gap-3 border-t py-3 text-[15px] lw-hairline first:border-t-0">
      <span className="text-muted-foreground">{label}</span>
      <span className="max-w-[62%] break-all text-right font-medium text-foreground">
        {value}
      </span>
    </div>
  )
}

function formatEquivalent(
  sats: number,
  code: string,
  rates: BtcRates | null
): string {
  const value = convertSats(sats, code, rates)
  if (value === null) return '...'
  if (code === 'SAT') return Math.round(value).toLocaleString()
  if (code === 'BTC') return trimFixed(value, 8)

  const maximumFractionDigits = Math.abs(value) >= 100 ? 0 : 2
  return value.toLocaleString(undefined, {
    minimumFractionDigits: 0,
    maximumFractionDigits
  })
}

function trimFixed(value: number, digits: number): string {
  const fixed = value.toFixed(digits)
  const trimmed = fixed.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '')
  return trimmed || '0'
}

function buildRecipientDetails(
  recipient: ResolvedRecipient | null,
  contact: Contact | null,
  t: Dict
): RecipientPreviewDetails | null {
  if (!recipient) return null
  const address = getLightningAddress(recipient)
  const domain = getRecipientDomain(recipient)
  const fallbackAvatar = domain ? getDomainAvatarUrl(domain) : null
  const displayName = firstUseful(
    contact?.displayName,
    contact?.name,
    recipient.profile?.name,
    address ? address.split('@')[0] : recipient.raw
  )

  return {
    displayName,
    subtitle: address ?? labelForRecipient(recipient, t),
    avatarUrl: contact?.avatarUrl ?? recipient.profile?.image ?? fallbackAvatar
  }
}

function destinationForReceipt(
  recipient: ResolvedRecipient | null
): string | null {
  if (!recipient) return null
  if (recipient.destination.kind === 'lnurl-pay') {
    return recipient.destination.address ?? recipient.raw
  }
  if (recipient.destination.kind === 'invoice') {
    return recipient.destination.description
  }
  return recipient.raw
}

function getLightningAddress(
  recipient: ResolvedRecipient | null
): string | null {
  if (recipient?.destination.kind !== 'lnurl-pay') return null
  return recipient.destination.address
}

function getRecipientDomain(
  recipient: ResolvedRecipient | null
): string | null {
  if (recipient?.destination.kind !== 'lnurl-pay') return null
  if (recipient.destination.host) return recipient.destination.host
  return typeof recipient.destination.address === 'string'
    ? (recipient.destination.address.split('@')[1] ?? null)
    : null
}

function firstUseful(...values: Array<string | null | undefined>): string {
  return values.find(value => value?.trim())?.trim() ?? ''
}

function labelForRecipient(recipient: ResolvedRecipient, t: Dict): string {
  switch (recipient.destination.kind) {
    case 'invoice':
      return t.send.kind.invoice
    case 'lnurl-pay':
      return t.send.kind.address
    case 'npub':
      return t.send.kind.nostrProfile
    default:
      return recipient.raw
  }
}

function labelForKind(kind: string, t: Dict): string {
  switch (kind) {
    case 'invoice':
      return t.send.kind.invoice
    case 'lnurl-pay':
      return t.send.kind.address
    case 'npub':
      return t.send.kind.nostrZap
    default:
      return kind
  }
}
