'use client'

import React, { useCallback, useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import {
  ArrowDownLeft,
  ArrowRight,
  ArrowUpRight,
  CheckCircle2,
  Copy,
  ExternalLink,
  QrCode,
  Send,
  Star,
  Wallet,
  X,
  Zap
} from 'lucide-react'
import { QRCodeSVG } from '@/components/ui/qr-code'
import { DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { LightningAddressInput } from '@/components/wallet/shared/lightning-address-input'
import { AmountHint, SATS_UNCLEAR } from '@/components/shared/amount-hint'
import { Spinner } from '@/components/ui/spinner'
import { cn } from '@/lib/utils'
import { formatRelativeTime } from '@/lib/client/format'
import { parseSats } from '@/lib/client/parse-amount'
import {
  useLiveRemoteWalletBalance,
  useRemoteWalletConnectionString,
  type RemoteWalletBalance,
  type RemoteWalletData
} from '@/lib/client/hooks/use-remote-wallets'
import { useAnimatedNumber } from '@/lib/client/hooks/use-animated-number'
import type { WalletAddress } from '@/lib/client/hooks/use-wallet-addresses'
import type { CardData } from '@/lib/client/hooks/use-cards'
import {
  lookupInvoice,
  makeInvoice,
  parseDestination,
  payInvoice,
  payLnurl,
  type MakeInvoiceResult,
  type ParsedDestination
} from '@/lib/client/nwc'
import { destinationKey } from '@/lib/client/nwc/pay'
import type { UnresolvedPayment } from '@/lib/client/nwc/unresolved-payments'
import { useUnresolvedPayments } from '@/lib/client/hooks/use-unresolved-payment'
import en from '@/lib/client/i18n/en'
import { withTimeout } from '@/lib/wallet/payment-outcome'
import { UnresolvedPaymentNotice } from '@/components/shared/unresolved-payment-notice'
import { useAuth } from '@/components/admin/auth-context'
import { toast } from 'sonner'

const delay = (ms: number) =>
  new Promise<void>(resolve => setTimeout(resolve, ms))
import { AutoHeight } from '@/components/ui/auto-height'
import { InfoField } from './info-field'
import { routesThroughPrimaryWallet } from './primary-wallet'
import { copyText } from '@/components/ui/copy-text'

interface Props {
  wallet: RemoteWalletData
  /** Caller's full LA list — used to count how many bind to this wallet. */
  addresses: WalletAddress[]
  /** Caller's full card list — used to count how many bind to this wallet. */
  cards: CardData[]
}

// WebLN provider shape. Lightweight — only the methods we actually call.
// `makeInvoice` is broader in the official spec but we only need the
// `paymentRequest` field back, so we type it tightly.
interface WebLnProvider {
  enable(): Promise<void>
  sendPayment(bolt11: string): Promise<{ preimage: string }>
  makeInvoice?(args: {
    amount: number
    defaultMemo?: string
  }): Promise<{ paymentRequest: string }>
}
type WebLnWindow = Window & { webln?: WebLnProvider }

/** The extension may ask its user first; nothing is sent until it answers. */
const WEBLN_WAIT_MS = 120_000
/** What payments to the browser extension's own wallet are recorded under. */
const WEBLN_DESTINATION = 'webln'

/**
 * Remote Wallet detail dialog. Balance is the dominant element with
 * inline Receive + Send sub-flows, wallet-style.
 *
 * Receive flow: enter amount → mint invoice via NWC → show + WebLN pay.
 * Send    flow: paste destination → optional amount step → pay via NWC.
 *
 * Both flows are scoped to THIS wallet (not the account primary wallet) — the
 * NWC URI is fetched on demand from `/api/remote-wallets/[id]/connection-string`.
 */
export function WalletDetailBody({ wallet, addresses, cards }: Props) {
  const isLive = wallet.status !== 'REVOKED'
  const balance = useLiveRemoteWalletBalance(isLive ? wallet.id : null)
  const animatedSats = useAnimatedNumber(balance.data?.balanceSats ?? null)
  // Incoming-payment loading state for the balance (WebLN-funded receive).
  const [receiving, setReceiving] = useState(false)

  const boundLas = addresses.filter(a => {
    return routesThroughPrimaryWallet(a, wallet.id, addresses)
  })
  const boundCards = cards.filter(c => c.remoteWalletId === wallet.id)

  const hasBalance = isLive && balance.data != null
  const state: 'searching' | 'connected' | 'error' | 'disabled' = !isLive
    ? 'disabled'
    : balance.error
      ? 'error'
      : hasBalance
        ? 'connected'
        : 'searching'
  const stateLabel = {
    connected: 'Connected',
    searching: 'Searching…',
    error: 'Unavailable',
    disabled: 'Disabled'
  }[state]

  return (
    <>
      <DialogHeader>
        {/*
            Title is the wallet's own name (with the Primary badge when
            applicable), not a generic "Remote Wallet" — there's only
            one of these dialogs on screen at a time, so the user
            doesn't need a category label; they need to know WHICH
            wallet they're looking at. The wallet identity row that
            used to sit under the balance is gone now (would have been
            redundant).
          */}
        <DialogTitle className="flex min-w-0 items-center gap-3">
          <span className="grid size-9 shrink-0 place-items-center rounded-full bg-white/8">
            <Wallet className="size-4" />
          </span>
          <span className="truncate">{wallet.name}</span>
          {wallet.isDefault && (
            <Badge variant="tone">
              <Star className="size-3 fill-current" />
              Primary
            </Badge>
          )}
        </DialogTitle>
      </DialogHeader>

      <div className="space-y-5">
        {/* HERO — balance card. Depth is the card's own gradient and rim;
            no glow behind it. */}
        <div className="lw-card relative rounded-2xl p-5">
          {/*
              Connection-state indicator — pinned to the top-right of
              the hero card. Status is a meta-signal about the data, not
              a number to read, so it doesn't belong in the centered
              balance stack; tucking it into the corner keeps the
              balance reading tall and clean while still surfacing
              the live link state at a glance.
            */}
          <div
            className="absolute right-4 top-4 z-10 flex items-center gap-1.5 text-xs font-medium text-muted-foreground"
            aria-label={`Balance ${state}`}
          >
            <span
              className={cn(
                'inline-block size-1.5 shrink-0 rounded-full',
                state === 'connected' && 'bg-success',
                state === 'searching' && 'bg-warning',
                state === 'error' && 'bg-danger',
                state === 'disabled' && 'bg-white/40'
              )}
            />
            {stateLabel}
          </div>

          <div className="relative">
            <div className="lw-label">Balance</div>
            <div
              className="mt-4 flex items-baseline gap-2"
              aria-label={`Balance ${state}`}
            >
              {/* The incoming state is the colour plus the spinner line
                  below: one moving thing, not a pulsing number too. */}
              <span
                className={cn(
                  'lw-balance text-5xl transition-colors',
                  !hasBalance && 'text-subtle',
                  receiving && 'text-success'
                )}
              >
                {hasBalance ? animatedSats.toLocaleString() : '—'}
              </span>
              <span className="text-base font-medium text-muted-foreground">
                sats
              </span>
            </div>
            {receiving && (
              <div className="flex animate-fade items-center gap-1.5 pt-2 text-xs font-medium text-success">
                <Spinner className="size-3" />
                Incoming payment…
              </div>
            )}
          </div>

          {/* WalletActions swaps between idle / amount / destination /
                invoice / amount-alby; each step fades in on its own
                (opacity only, see `AutoHeight`). */}
          <div className="relative mt-6">
            <AutoHeight>
              <WalletActions
                walletId={wallet.id}
                walletName={wallet.name}
                disabled={!isLive}
                onPaid={() => balance.refetch()}
                onReceivingChange={setReceiving}
              />
            </AutoHeight>
          </div>
        </div>

        <div className="lw-inset grid grid-cols-2 gap-x-4 gap-y-5 rounded-2xl p-4">
          <InfoField
            label="Type"
            value={
              <Badge variant="outline" className="font-mono font-medium">
                {wallet.type}
              </Badge>
            }
          />
          <InfoField
            label="Status"
            value={
              <Badge
                variant={
                  wallet.status === 'ACTIVE'
                    ? 'success'
                    : wallet.status === 'REVOKED'
                      ? 'destructive'
                      : 'secondary'
                }
                className="font-mono font-medium"
              >
                {wallet.status}
              </Badge>
            }
          />

          <InfoField
            label="Bound addresses"
            value={
              boundLas.length === 0 ? (
                <span className="text-muted-foreground">None</span>
              ) : (
                <span className="tabular-nums">{boundLas.length}</span>
              )
            }
          />
          <InfoField
            label="Bound cards"
            value={
              boundCards.length === 0 ? (
                <span className="text-muted-foreground">None</span>
              ) : (
                <span className="tabular-nums">{boundCards.length}</span>
              )
            }
          />

          <InfoField
            label="Created"
            value={formatRelativeTime(wallet.createdAt)}
          />
          <InfoField
            label="Updated"
            value={formatRelativeTime(wallet.updatedAt)}
          />
        </div>
      </div>

      <DialogFooter>
        <Button variant="secondary" asChild>
          <Link href={`/admin/remote-wallets/${wallet.id}`}>
            <ExternalLink />
            Open wallet
          </Link>
        </Button>
      </DialogFooter>
    </>
  )
}

// ── Receive + Send inline actions ────────────────────────────────────────

/**
 * First line of an inline step: what the step is (arrow + a few words) and,
 * on the right, the way out. Keeping Cancel up here leaves the row below
 * to the field and its one action, so the field gets the full width.
 * 34px to the eye, 44px to the finger.
 */
function StepHeader({
  icon,
  children,
  onCancel,
  disabled
}: {
  icon: React.ReactNode
  children: React.ReactNode
  onCancel: () => void
  disabled: boolean
}) {
  return (
    <div className="flex min-w-0 items-center gap-2 text-[13px] font-medium text-muted-foreground">
      {icon}
      <span className="min-w-0 flex-1 truncate">{children}</span>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className="relative -mr-2 shrink-0 text-muted-foreground before:absolute before:-inset-[5px] hover:text-foreground"
        onClick={onCancel}
        disabled={disabled}
        aria-label="Cancel"
      >
        <X />
      </Button>
    </div>
  )
}

type ReceiveStep = 'idle' | 'amount' | 'invoice' | 'paid'
type SendStep =
  | 'idle'
  // destination paste / type. WebLN shortcut also surfaces here.
  | 'destination'
  // amount input — used both for a regular LA destination AND for the
  // "Send to Alby" WebLN shortcut (the user enters how many sats to
  // send into their Alby wallet).
  | 'amount'
  | 'amount-alby'
  // Terminal success screen shown once a send settles.
  | 'sent'

/**
 * Receive + Send action row with inline sub-flows that morph in place
 * over the action buttons. Receive and Send are mutually exclusive —
 * starting one cancels the other.
 *
 * Receive:
 *   idle → amount input → mint via NWC → invoice card (copy + WebLN pay).
 *
 * Send:
 *   idle → destination paste box → (if LA / amount-less invoice) amount
 *   input → pay via NWC.
 *
 * Send to Alby (only when window.webln is present):
 *   idle → destination paste box (with "Send to Alby" pill) → amount
 *   input → webln.makeInvoice → pay the returned bolt11 via NWC. The
 *   amount step is identical to the LA path, just with a different
 *   submit handler.
 */
export function WalletActions({
  walletId,
  walletName,
  disabled,
  onPaid,
  onReceivingChange
}: {
  walletId: string
  walletName: string
  disabled: boolean
  /** Fired when a minted receive invoice is detected settled — lets the host
   *  page refresh balance / transactions immediately instead of waiting for
   *  the next poll. */
  onPaid?: () => void
  /** Fired while a WebLN-funded receive is in flight (true once the WebLN
   *  payment is sent, false once it arrives or the flow resets) so the host
   *  can show the balance "incoming" loading state. */
  onReceivingChange?: (receiving: boolean) => void
}) {
  // Receive state
  const [receiveStep, setReceiveStep] = useState<ReceiveStep>('idle')
  const [receiveAmount, setReceiveAmount] = useState('')
  const [minting, setMinting] = useState(false)
  const [invoice, setInvoice] = useState<MakeInvoiceResult | null>(null)
  // QR toggle on the invoice screen. Defaults off — the user might just
  // want to copy the bolt11 to paste somewhere else. Reset on resetReceive
  // so the next mint starts back in text mode.
  const [showQr, setShowQr] = useState(false)
  // True after a WebLN-funded receive is sent, until it lands (or is reset).
  const [awaitingReceipt, setAwaitingReceipt] = useState(false)

  // Send state
  const [sendStep, setSendStep] = useState<SendStep>('idle')
  const [destinationInput, setDestinationInput] = useState('')
  const [destination, setDestination] = useState<ParsedDestination | null>(null)
  const [sendAmount, setSendAmount] = useState('')
  // Amount of the just-settled send, shown on the success screen.
  const [sentAmount, setSentAmount] = useState<number | null>(null)
  const [paying, setPaying] = useState(false)
  // Where the user chose to pay although earlier payments there have no
  // outcome, and the attempts they were warned of.
  const [again, setAgain] = useState<{
    to: string | null
    attempts: string[]
  } | null>(null)
  const { account, to, check, dismiss } = useUnresolvedPayments()
  const sendingTo =
    sendStep === 'amount-alby'
      ? WEBLN_DESTINATION
      : sendStep !== 'idle' && destination
        ? destinationKey(destination)
        : null
  const unresolved =
    paying || (again && again.to === sendingTo)
      ? null
      : to(sendingTo, sendingTo)

  // Shared
  const [hasWebLn, setHasWebLn] = useState(false)
  const [payingWebLn, setPayingWebLn] = useState(false)

  const needsNwc = receiveStep !== 'idle' || sendStep !== 'idle'
  const connection = useRemoteWalletConnectionString(needsNwc ? walletId : null)

  // ── Robust send settlement detection ───────────────────────────────────
  // The client NWC link can get congested behind a slow `pay_invoice`, so we
  // also watch the *server* balance endpoint (an independent NWC connection)
  // and treat a balance drop as confirmation — the signal that always works.
  const { apiClient } = useAuth()

  const fetchServerBalance = useCallback(async (): Promise<number | null> => {
    try {
      const r = await apiClient.get<RemoteWalletBalance>(
        `/api/remote-wallets/${walletId}/balance`
      )
      // An unreachable wallet reads as 0, which would look like the money left.
      if (r?.reachable === false) return null
      return typeof r?.balanceSats === 'number' ? r.balanceSats : null
    } catch {
      return null
    }
  }, [apiClient, walletId])

  const waitForSend = useCallback(
    async (
      baseline: number | null,
      amountSats: number,
      isPayOk: () => boolean,
      getPayError: () => unknown
    ): Promise<boolean> => {
      // Require the balance to fall by ~the sent amount (not just any sat) so a
      // stray 1-sat LNCurl maintenance tick can't be mistaken for the send.
      const threshold = Math.max(1, Math.floor(amountSats))
      // No deadline of its own: the payment call always ends, and giving up
      // before it does would offer to pay again while it is in flight.
      while (true) {
        if (isPayOk()) return true
        if (baseline != null) {
          const now = await fetchServerBalance()
          if (now != null && baseline - now >= threshold) return true
        }
        if (getPayError()) {
          // Pay errored — one last balance check (settled-but-response-lost)
          // before we declare failure.
          if (baseline != null) {
            const now = await fetchServerBalance()
            if (now != null && baseline - now >= threshold) return true
          }
          return false
        }
        await delay(2500)
      }
    },
    [fetchServerBalance]
  )

  // WebLN feature-detect on any mode change.
  useEffect(() => {
    if (typeof window === 'undefined') return
    setHasWebLn(!!(window as WebLnWindow).webln)
  }, [receiveStep, sendStep])

  // ── Live payment detection ─────────────────────────────────────────────
  // While the minted invoice is on screen, poll `lookup_invoice` until the
  // wallet reports it settled, then flip to the success state. Kept in a ref
  // so a changing `onPaid` closure doesn't tear down the poll mid-wait.
  const onPaidRef = useRef(onPaid)
  useEffect(() => {
    onPaidRef.current = onPaid
  }, [onPaid])

  const onReceivingChangeRef = useRef(onReceivingChange)
  useEffect(() => {
    onReceivingChangeRef.current = onReceivingChange
  }, [onReceivingChange])

  useEffect(() => {
    if (receiveStep !== 'invoice' || !invoice) return
    const nwc = connection.data?.connectionString
    if (!nwc) return
    const hash = invoice.paymentHash
    let cancelled = false

    const check = async () => {
      try {
        const { settled } = await lookupInvoice(nwc, hash)
        if (!cancelled && settled) {
          setReceiveStep('paid')
          setAwaitingReceipt(false)
          onReceivingChangeRef.current?.(false)
          onPaidRef.current?.()
        }
      } catch {
        // Transport hiccup — keep polling; the invoice is still valid.
      }
    }

    void check()
    const interval = setInterval(check, 2500)
    return () => {
      cancelled = true
      clearInterval(interval)
    }
  }, [receiveStep, invoice, connection.data])

  // ── Resets ─────────────────────────────────────────────────────────
  const resetReceive = useCallback(() => {
    setReceiveStep('idle')
    setReceiveAmount('')
    setInvoice(null)
    setShowQr(false)
    setPayingWebLn(false)
    setAwaitingReceipt(false)
    onReceivingChangeRef.current?.(false)
  }, [])

  const resetSend = useCallback(() => {
    setSendStep('idle')
    setDestinationInput('')
    setDestination(null)
    setSendAmount('')
    setSentAmount(null)
    setPaying(false)
    setAgain(null)
  }, [])

  // Mutual exclusion: when opening one flow, ensure the other is idle.
  const openReceive = useCallback(() => {
    resetSend()
    setReceiveStep('amount')
  }, [resetSend])

  const openSend = useCallback(() => {
    resetReceive()
    setSendStep('destination')
  }, [resetReceive])

  // ── Receive: mint invoice via NWC ──────────────────────────────────
  const handleReceiveSubmit = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault()
      const sats = parseSats(receiveAmount)
      if (!sats) {
        toast.error('Enter a positive amount')
        return
      }
      const nwc = connection.data?.connectionString
      if (!nwc) {
        toast.error('Wallet connection unavailable')
        return
      }
      setMinting(true)
      try {
        const inv = await makeInvoice(nwc, sats, `Receive to ${walletName}`)
        setInvoice(inv)
        setReceiveStep('invoice')
      } catch (err) {
        toast.error(
          err instanceof Error ? err.message : 'Could not mint invoice'
        )
      } finally {
        setMinting(false)
      }
    },
    [receiveAmount, connection.data, walletName]
  )

  const handleCopyInvoice = useCallback(async () => {
    if (!invoice) return
    if (await copyText(invoice.bolt11)) {
      toast.success('Invoice copied')
    } else {
      toast.error('Copy failed')
    }
  }, [invoice])

  const handleWebLnPayInvoice = useCallback(async () => {
    if (!invoice) return
    const w = window as WebLnWindow
    if (!w.webln) return
    setPayingWebLn(true)
    try {
      await w.webln.enable()
      await w.webln.sendPayment(invoice.bolt11)
      // Don't close the flow — stay on the invoice and let the settlement poll
      // confirm arrival. Flag "awaiting receipt" so the balance shows an
      // incoming-loading state until the funds land.
      setAwaitingReceipt(true)
      onReceivingChangeRef.current?.(true)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'WebLN payment failed')
    } finally {
      setPayingWebLn(false)
    }
  }, [invoice])

  // ── Send: pay a parsed destination ─────────────────────────────────
  // Declared first so `handleDestinationSubmit` can capture it cleanly
  // through its `useCallback` deps array (the rendered button always
  // sees the latest closure either way, but the deps are honest).
  const payDestination = useCallback(
    async (dest: ParsedDestination, amountSats: number) => {
      const nwc = connection.data?.connectionString
      if (!nwc) {
        toast.error('Wallet connection unavailable')
        return
      }
      setPaying(true)
      // Snapshot the server balance, fire the pay, then resolve on whichever
      // confirms first — the pay response OR the balance dropping. This is what
      // unblocks the "settled but the pay_invoice response never came" hang.
      const baseline = await fetchServerBalance()
      let payOk = false
      let payError: unknown = null
      const options = {
        account,
        destination: destinationKey(dest),
        walletId,
        again: again?.to === destinationKey(dest) ? again.attempts : []
      }
      void (
        dest.kind === 'invoice'
          ? payInvoice(
              nwc,
              dest.bolt11,
              dest.amountSats ? undefined : amountSats,
              options
            )
          : dest.kind === 'lnurl-pay'
            ? payLnurl(nwc, dest, amountSats, undefined, options)
            : Promise.reject(new Error('Unsupported destination'))
      )
        .then(() => {
          payOk = true
        })
        .catch(err => {
          payError = err
        })

      const settled = await waitForSend(
        baseline,
        amountSats,
        () => payOk,
        () => payError
      )
      setPaying(false)
      setAgain(null)
      if (settled) {
        setSentAmount(amountSats)
        setSendStep('sent')
        onPaidRef.current?.()
      } else {
        toast.error(
          payError instanceof Error ? payError.message : 'Payment failed'
        )
      }
    },
    [connection.data, fetchServerBalance, waitForSend, account, walletId, again]
  )

  async function checkUnresolved(payment: UnresolvedPayment) {
    try {
      if (await check(payment)) {
        setSentAmount(payment.amountSats)
        setSendStep('sent')
        onPaidRef.current?.()
      } else {
        toast.success(en.shared.unresolvedPayment.notPaid)
      }
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : 'Could not check the payment'
      )
    }
  }

  // ── Send: parse destination + dispatch to next step ────────────────
  const handleDestinationSubmit = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault()
      const raw = destinationInput.trim()
      if (!raw) return
      let parsed: ParsedDestination
      try {
        parsed = parseDestination(raw)
      } catch (err) {
        toast.error(err instanceof Error ? err.message : 'Invalid destination')
        return
      }
      setDestination(parsed)

      if (parsed.kind === 'npub') {
        toast.error('Sending to npub is not supported yet')
        return
      }
      if (parsed.kind === 'invoice' && parsed.amountSats) {
        // Invoice carries its own amount — pay immediately.
        await payDestination(parsed, parsed.amountSats)
        return
      }
      // Either an amount-less invoice (unusual) or an LNURL/LA — need
      // an amount from the user.
      setSendStep('amount')
    },
    [destinationInput, payDestination]
  )

  const handleSendAmountSubmit = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault()
      const sats = parseSats(sendAmount)
      if (!sats) {
        toast.error('Enter a positive amount')
        return
      }

      // "Send to Alby" branch — no destination parsed; we ask WebLN to
      // mint an invoice FOR the user's Alby wallet, then pay it via
      // our NWC connection.
      if (sendStep === 'amount-alby') {
        const w = window as WebLnWindow
        if (!w.webln?.makeInvoice) {
          toast.error('WebLN unavailable')
          return
        }
        const nwc = connection.data?.connectionString
        if (!nwc) {
          toast.error('Wallet connection unavailable')
          return
        }
        setPaying(true)
        try {
          const noAnswer = 'Your browser extension did not answer'
          await withTimeout(w.webln.enable(), WEBLN_WAIT_MS, noAnswer)
          const { paymentRequest } = await withTimeout(
            w.webln.makeInvoice({
              amount: sats,
              defaultMemo: `From ${walletName}`
            }),
            WEBLN_WAIT_MS,
            noAnswer
          )
          const baseline = await fetchServerBalance()
          let payOk = false
          let payError: unknown = null
          void payInvoice(nwc, paymentRequest, undefined, {
            account,
            destination: WEBLN_DESTINATION,
            walletId,
            again: again?.to === WEBLN_DESTINATION ? again.attempts : []
          })
            .then(() => {
              payOk = true
            })
            .catch(err => {
              payError = err
            })
          const settled = await waitForSend(
            baseline,
            sats,
            () => payOk,
            () => payError
          )
          if (settled) {
            setSentAmount(sats)
            setSendStep('sent')
            onPaidRef.current?.()
          } else {
            toast.error(
              payError instanceof Error ? payError.message : 'Send failed'
            )
          }
        } catch (err) {
          toast.error(err instanceof Error ? err.message : 'Send failed')
        } finally {
          setPaying(false)
          setAgain(null)
        }
        return
      }

      // Standard branch — pay against the parsed destination.
      if (!destination) {
        toast.error('No destination')
        return
      }
      await payDestination(destination, sats)
    },
    [
      sendAmount,
      sendStep,
      destination,
      connection.data,
      walletName,
      payDestination,
      fetchServerBalance,
      waitForSend,
      account,
      walletId,
      again
    ]
  )

  // ── Render: Send SENT state — success animation ────────────────────
  if (sendStep === 'sent') {
    return (
      <div className="lw-tint lw-tint-success flex animate-pop flex-col items-center gap-4 rounded-2xl p-5 text-center">
        {/* A payment is the one thing that earns a longer animation: the
            mark pops in and a single ring opens out twice, then rests. */}
        <div className="relative flex items-center justify-center">
          <span className="absolute inline-flex size-14 animate-ring-once rounded-full bg-success/30" />
          <CheckCircle2 className="relative size-14 animate-success-pop text-success" />
        </div>
        <div className="space-y-1.5">
          <p className="text-sm font-medium text-muted-foreground">
            Payment sent
          </p>
          {sentAmount != null && (
            <p className="lw-balance text-2xl">
              −{sentAmount.toLocaleString()} sats
            </p>
          )}
        </div>
        <Button
          type="button"
          variant="secondary"
          className="w-full"
          onClick={resetSend}
        >
          Done
        </Button>
      </div>
    )
  }

  // ── Render: Receive PAID state — success animation ─────────────────
  if (receiveStep === 'paid') {
    return (
      <div className="lw-tint lw-tint-success flex animate-pop flex-col items-center gap-4 rounded-2xl p-5 text-center">
        {/* A payment is the one thing that earns a longer animation: the
            mark pops in and a single ring opens out twice, then rests. */}
        <div className="relative flex items-center justify-center">
          <span className="absolute inline-flex size-14 animate-ring-once rounded-full bg-success/30" />
          <CheckCircle2 className="relative size-14 animate-success-pop text-success" />
        </div>
        <div className="space-y-1.5">
          <p className="text-sm font-medium text-muted-foreground">
            Payment received
          </p>
          {invoice && (
            <p className="lw-balance text-2xl">
              +{invoice.amountSats.toLocaleString()} sats
            </p>
          )}
        </div>
        <Button
          type="button"
          variant="secondary"
          className="w-full"
          onClick={resetReceive}
        >
          Done
        </Button>
      </div>
    )
  }

  // ── Render: Receive INVOICE state (takes over the action area) ─────
  if (receiveStep === 'invoice' && invoice) {
    const preview =
      invoice.bolt11.length > 22
        ? `${invoice.bolt11.slice(0, 12)}…${invoice.bolt11.slice(-8)}`
        : invoice.bolt11
    return (
      <div className="lw-inset flex animate-fade flex-col gap-3 rounded-2xl p-4">
        <div className="flex items-center justify-between gap-2">
          <span className="lw-label text-[10px]">Invoice</span>
          <span className="text-sm font-semibold tabular-nums">
            {invoice.amountSats.toLocaleString()} sats
          </span>
        </div>
        {/* QR code — toggleable via the QR button below. Rendered on a
            white tile so it stays scannable on Night. Upper case packs the
            bolt11 into denser modules (bolt11 is base-32, both cases scan
            identically). */}
        {showQr && (
          <div className="flex animate-fade justify-center">
            <div className="rounded-xl bg-white p-3">
              <QRCodeSVG
                value={invoice.bolt11.toUpperCase()}
                size={200}
                level="M"
              />
            </div>
          </div>
        )}
        <div className="flex items-center gap-2">
          <code className="min-w-0 flex-1 truncate rounded-md bg-black/40 px-3 py-2.5 font-mono text-xs text-muted-foreground">
            {preview}
          </code>
          <Button
            type="button"
            variant="secondary"
            size="icon"
            className="shrink-0"
            onClick={handleCopyInvoice}
            aria-label="Copy invoice"
          >
            <Copy />
          </Button>
          {/* A toggle, not a second primary: pressed is a tone tint. */}
          <Button
            type="button"
            variant={showQr ? 'outline' : 'secondary'}
            size="icon"
            className={cn(
              'shrink-0',
              showQr &&
                'bg-[rgb(var(--lw-tone-rgb)/0.12)] text-tone-light inset-ring inset-ring-primary/55'
            )}
            onClick={() => setShowQr(v => !v)}
            aria-label={showQr ? 'Hide QR code' : 'Show QR code'}
            aria-pressed={showQr}
          >
            <QrCode />
          </Button>
        </div>
        {awaitingReceipt ? (
          <div className="flex animate-fade flex-col gap-2.5">
            <div className="lw-tint lw-tint-success flex items-center justify-center gap-2 rounded-xl py-3 text-sm font-medium text-success">
              <Spinner size={16} />
              Waiting for payment to arrive…
            </div>
            <Button type="button" variant="secondary" onClick={resetReceive}>
              Dismiss
            </Button>
          </div>
        ) : (
          <div className="flex gap-2.5">
            {hasWebLn && (
              <Button
                type="button"
                className="flex-1"
                onClick={handleWebLnPayInvoice}
                disabled={payingWebLn}
              >
                {payingWebLn ? (
                  <Spinner size={16} />
                ) : (
                  <>
                    <Zap />
                    Pay with WebLN
                  </>
                )}
              </Button>
            )}
            <Button
              type="button"
              variant="secondary"
              className={cn(!hasWebLn && 'flex-1')}
              onClick={resetReceive}
            >
              Done
            </Button>
          </div>
        )}
      </div>
    )
  }

  // ── Render: Receive AMOUNT state (in place of the Receive button) ──
  if (receiveStep === 'amount') {
    // Lock the form while we're talking to the relay so the user
    // can't double-submit, edit the amount mid-mint, or cancel into a
    // weird state (cancel still resets the UI but blocks accidental
    // taps while the spinner is up).
    const busy = minting || connection.loading
    return (
      <form
        onSubmit={handleReceiveSubmit}
        className="flex animate-fade flex-col gap-3"
      >
        {/* Header — mirrors the "To <target>" line on the send amount
            step so the two flows read symmetrically: arrow + verb,
            small muted text, the way out on the right. */}
        <StepHeader
          icon={<ArrowDownLeft className="size-3.5 shrink-0" />}
          onCancel={resetReceive}
          disabled={busy}
        >
          Deposit
        </StepHeader>
        <div className="flex items-center gap-2">
          <Input
            inputMode="numeric"
            autoFocus
            placeholder="sats"
            value={receiveAmount}
            onChange={e => setReceiveAmount(e.target.value)}
            disabled={busy}
            aria-invalid={
              receiveAmount.trim() !== '' && !parseSats(receiveAmount)
            }
            aria-describedby="receive-amount-hint"
            className="min-w-0 flex-1 tabular-nums"
          />
          <Button
            type="submit"
            size="icon"
            className="shrink-0"
            disabled={busy || !parseSats(receiveAmount)}
            aria-label="Generate invoice"
          >
            {busy ? <Spinner size={16} /> : <ArrowRight />}
          </Button>
        </div>
        <SatsHint id="receive-amount-hint" text={receiveAmount} />
      </form>
    )
  }

  // ── Render: a payment to this destination has no outcome yet ───────
  if (unresolved) {
    return (
      <div className="flex flex-col gap-3">
        <StepHeader
          icon={<ArrowUpRight className="size-3.5 shrink-0" />}
          onCancel={resetSend}
          disabled={false}
        >
          Send
        </StepHeader>
        <UnresolvedPaymentNotice
          payment={unresolved}
          onCheck={() => checkUnresolved(unresolved)}
          onPayAgain={attempts => setAgain({ to: sendingTo, attempts })}
          onDismiss={dismiss}
        />
      </div>
    )
  }

  // ── Render: Send AMOUNT state (LA destination, or amount-less invoice). ──
  // Also covers the "Send to Alby" shortcut (`amount-alby`).
  if (sendStep === 'amount' || sendStep === 'amount-alby') {
    const target =
      sendStep === 'amount-alby'
        ? 'Alby'
        : destination?.kind === 'lnurl-pay'
          ? (destination.address ?? destination.host ?? 'recipient')
          : destination?.kind === 'invoice'
            ? 'invoice'
            : 'recipient'
    // Lock everything (input, cancel, submit) while a payment is in
    // flight. Without this the user could double-tap the arrow and
    // pay twice, or change the amount mid-NWC-call into a stale
    // toast.
    const busy = paying || connection.loading
    return (
      <form
        onSubmit={handleSendAmountSubmit}
        className="flex animate-fade flex-col gap-3"
      >
        <StepHeader
          icon={<ArrowUpRight className="size-3.5 shrink-0" />}
          onCancel={resetSend}
          disabled={busy}
        >
          To <span className="text-foreground">{target}</span>
        </StepHeader>
        <div className="flex items-center gap-2">
          <Input
            inputMode="numeric"
            autoFocus
            placeholder="sats"
            value={sendAmount}
            onChange={e => setSendAmount(e.target.value)}
            disabled={busy}
            aria-invalid={sendAmount.trim() !== '' && !parseSats(sendAmount)}
            aria-describedby="send-amount-hint"
            className="min-w-0 flex-1 tabular-nums"
          />
          <Button
            type="submit"
            size="icon"
            className="shrink-0"
            disabled={busy || !parseSats(sendAmount)}
            aria-label="Send"
          >
            {busy ? <Spinner size={16} /> : <ArrowUpRight />}
          </Button>
        </div>
        <SatsHint id="send-amount-hint" text={sendAmount} />
      </form>
    )
  }

  // ── Render: Send DESTINATION state (paste invoice / LA) ────────────
  if (sendStep === 'destination') {
    // Becomes busy when a bolt11 with embedded amount triggers
    // payment immediately on submit (no amount step to render).
    const busy = paying || connection.loading
    return (
      <div className="flex animate-fade flex-col gap-3">
        <StepHeader
          icon={<ArrowUpRight className="size-3.5 shrink-0" />}
          onCancel={resetSend}
          disabled={busy}
        >
          Send to
        </StepHeader>
        <form
          onSubmit={handleDestinationSubmit}
          className="flex items-center gap-2"
        >
          <LightningAddressInput
            autoFocus
            allowNonAddress
            placeholder="Lightning address or invoice"
            value={destinationInput}
            onChange={setDestinationInput}
            disabled={busy}
            className="min-w-0 flex-1 font-mono text-sm placeholder:font-sans"
          />
          <Button
            type="submit"
            size="icon"
            className="shrink-0"
            disabled={busy || !destinationInput.trim()}
            aria-label="Continue"
          >
            {busy ? <Spinner size={16} /> : <ArrowRight />}
          </Button>
        </form>
        {hasWebLn && (
          // Shortcut: skip the destination input and use WebLN to mint
          // an invoice the user's Alby wallet receives. The amount step
          // is the same as the regular LA path. Styled quieter than the
          // main destination submit (a rim, no fill) so it reads as "or,
          // alternatively…" rather than competing with the form above.
          <Button
            type="button"
            variant="outline"
            className="w-full animate-fade text-muted-foreground hover:text-foreground"
            onClick={() => setSendStep('amount-alby')}
            disabled={busy}
          >
            <Send />
            Send to Alby
          </Button>
        )}
      </div>
    )
  }

  // ── Render: idle (default) — Receive + Send side by side. ──────────
  return (
    <div className="flex gap-2.5">
      <Button
        type="button"
        variant="secondary"
        className="flex-1"
        disabled={disabled}
        onClick={openReceive}
      >
        <ArrowDownLeft />
        Receive
      </Button>
      <Button
        type="button"
        className="flex-1"
        disabled={disabled}
        onClick={openSend}
      >
        <ArrowUpRight />
        Send
      </Button>
    </div>
  )
}

function SatsHint({ id, text }: { id: string; text: string }) {
  const sats = parseSats(text)
  return (
    <AmountHint
      id={id}
      text={text}
      understood={sats === null ? null : `${sats.toLocaleString()} sats`}
      error={SATS_UNCLEAR}
    />
  )
}
