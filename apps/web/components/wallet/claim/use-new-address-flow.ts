'use client'

import { useState, useEffect, useRef, useCallback, type FormEvent } from 'react'
import { toast } from 'sonner'
import { useSettings } from '@/lib/client/hooks/use-settings'
import { useUsernameAvailability } from '@/lib/client/hooks/use-username-availability'
import { useAddressMutations } from '@/lib/client/hooks/use-wallet-addresses'
import { useAuth } from '@/components/admin/auth-context'
import { pollVerifyUrl, checkVerifyOnce } from '@/lib/client/lnurl'
import { ApiClientError } from '@/lib/client/api-client'
import { useT } from '@/lib/client/i18n'
import { copyText } from '@/components/ui/copy-text'
import { useTimeout } from '@/lib/client/hooks/use-timeout'
import { PENDING_INVOICE_KEY } from '@/lib/client/cache/session-cache'

export const USERNAME_RE = /^[a-z0-9]+$/

/**
 * Minimal shape of the `window.webln` object (WebLN / LNURL-auth browser
 * extensions). We only use `enable` + `sendPayment`; everything else is
 * intentionally omitted.
 */
interface WebLnProvider {
  enable(): Promise<void>
  sendPayment(bolt11: string): Promise<{ preimage: string }>
}
type WebLnWindow = Window & { webln?: WebLnProvider }

export type NewAddressStep = 'username' | 'payment' | 'success'

export interface InvoiceData {
  id: string
  bolt11: string
  paymentHash: string
  amountSats: number
  verify?: string
  expiresAt: string
  /** The username it was minted for. Added here, absent from the API response. */
  username?: string
  /** The account it was minted under. Nobody else is shown it. */
  pubkey?: string | null
  /**
   * Proof of payment, once known. An invoice that carries it is never minted
   * again: it is claimed, for this username or for another one.
   */
  preimage?: string
}

const isExpired = (invoice: InvoiceData) =>
  new Date(invoice.expiresAt).getTime() <= Date.now()

/**
 * The in-flight invoice is stashed so a page refresh, a closed dialog or an
 * expired session does not strand a user who already paid. It goes only when it
 * gave its address or when the provider says it expired unpaid. sessionStorage,
 * not localStorage: scoped to the tab, cleared when it closes.
 */
function stashInvoice(invoice: InvoiceData) {
  sessionStorage.setItem(PENDING_INVOICE_KEY, JSON.stringify(invoice))
}

function readStash(pubkey: string | null): InvoiceData | null {
  try {
    const raw = sessionStorage.getItem(PENDING_INVOICE_KEY)
    const saved = raw ? (JSON.parse(raw) as InvoiceData) : null
    return saved?.pubkey && saved.pubkey !== pubkey ? null : saved
  } catch {
    return null
  }
}

export interface UseNewAddressFlowOptions {
  /**
   * Whether the flow is live. The dialog passes its `open` prop; the
   * full-screen wallet screen passes `true` (it's "open" for its whole
   * mounted life). When this flips to `false`, all step state resets.
   */
  active: boolean
  initialUsername?: string
  /** Fired once the address is created (free path) or claimed (paid path). */
  onCreated: () => void
}

export interface NewAddressFlowState {
  step: NewAddressStep
  username: string
  setUsername: (value: string) => void
  available: boolean | null
  checking: boolean
  formatError: string | null
  submitting: boolean
  submitDisabled: boolean
  /** A paid invoice waits for a username: the next one is not charged. */
  alreadyPaid: boolean
  domain: string
  handleSubmit: (e?: FormEvent) => Promise<void>
  // Payment step
  invoice: InvoiceData | null
  /**
   * Why the invoice could not be minted, when the paid path was entered but
   * the provider never handed back a payable bolt11. Non-null implies
   * `invoice === null` on the payment step.
   */
  mintError: string | null
  paymentStatus: 'waiting' | 'detected' | 'expired'
  copied: boolean
  hasWebLn: boolean
  payingWithWallet: boolean
  manualChecking: boolean
  handleWebLnPay: () => Promise<void>
  handleCopy: () => void
  handleManualCheck: () => Promise<void>
  mintInvoiceAndShowQr: () => Promise<void>
  /** Abort the payment attempt and return to the username picker. */
  backFromPayment: () => void
  // Success step
  claimedAddress: string | null
}

/**
 * Headless claim-a-lightning-address flow. Holds the entire state machine
 * (choose username → optional paid QR payment → success) so it can drive both
 * the admin `NewAddressDialog` modal and the full-screen wallet claim screen
 * without duplicating the availability check, the 402→invoice/WebLN/LUD-21
 * verify/claim paid path, or the refresh-resume logic.
 *
 * If paid registration is on and the caller doesn't bypass, the POST to
 * /api/wallet/addresses returns 402 — we then mint a LUD-16 invoice via
 * POST /api/invoices with purpose `wallet-address` and surface the payment
 * step. Once the LUD-21 `verify` URL reports settled, we claim with the
 * preimage and the server creates the address on the claim route.
 */
export function useNewAddressFlow({
  active,
  initialUsername = '',
  onCreated
}: UseNewAddressFlowOptions): NewAddressFlowState {
  const t = useT()
  const tc = t.claim
  const { data: settings } = useSettings()
  const { apiClient, pubkey } = useAuth()
  const { createAddress, creating } = useAddressMutations()

  const [step, setStep] = useState<NewAddressStep>('username')
  const [username, setUsername] = useState(initialUsername)
  // Local submitting flag covers BOTH legs of the create path — the
  // `createAddress` mutation and the follow-up invoice mint on 402 —
  // so the Create button stays in its spinner state until the UI
  // actually advances to the payment (or success) step.
  const [submitting, setSubmitting] = useState(false)

  // Payment step state
  const [invoice, setInvoice] = useState<InvoiceData | null>(null)
  // The paid invoice that has no address yet. It outlives the payment step
  // and the closing of the flow.
  const [paid, setPaid] = useState<InvoiceData | null>(null)
  const [mintError, setMintError] = useState<string | null>(null)
  const [paymentStatus, setPaymentStatus] = useState<
    'waiting' | 'detected' | 'expired'
  >('waiting')
  const [copied, setCopied] = useState(false)
  const resetLater = useTimeout()
  const [hasWebLn, setHasWebLn] = useState(false)
  const [payingWithWallet, setPayingWithWallet] = useState(false)
  const [manualChecking, setManualChecking] = useState(false)
  const abortRef = useRef<AbortController | null>(null)
  // Guards against two settlement signals (poller + manual check / WebLN)
  // racing to claim the same invoice and double-firing the claim request.
  const claimingRef = useRef(false)

  // Success step state
  const [claimed, setClaimed] = useState<string | null>(null)

  // Detect a WebLN provider (Alby / other Lightning browser extension).
  // Some extensions inject `window.webln` asynchronously, so we re-check
  // when the flow becomes active and each time we enter the payment step
  // rather than relying on a once-at-mount sniff.
  useEffect(() => {
    if (typeof window === 'undefined') return
    setHasWebLn(!!(window as WebLnWindow).webln)
  }, [active, step])

  const domain = settings?.domain || tc.yourDomain
  // Only the server's answer carries the domain; a bare username gets it here,
  // when the settings are loaded.
  const claimedAddress =
    claimed && !claimed.includes('@') ? `${claimed}@${domain}` : claimed
  const formatError =
    username.length === 0
      ? null
      : username.length > 16
        ? tc.errors.maxLength
        : !USERNAME_RE.test(username)
          ? tc.errors.charset
          : null

  const { available, checking } = useUsernameAvailability(
    active && step === 'username' && !formatError ? username : ''
  )

  // Reset when the flow goes inactive. The stash stays: its invoice may be paid.
  useEffect(() => {
    if (!active) {
      abortRef.current?.abort()
      claimingRef.current = false
      setStep('username')
      setUsername(initialUsername)
      setInvoice(null)
      setMintError(null)
      setPaymentStatus('waiting')
      setCopied(false)
      setClaimed(null)
      setSubmitting(false)
      setPayingWithWallet(false)
      setManualChecking(false)
    }
  }, [initialUsername, active])

  // Cleanup polling on unmount.
  useEffect(() => {
    return () => {
      abortRef.current?.abort()
    }
  }, [])

  // Single entry point for turning a settlement preimage into a claimed
  // address. Shared by the background poller, the manual "check now" button,
  // and the WebLN payment path so they can't race or diverge. The claimingRef
  // guard makes concurrent calls a no-op rather than a double claim.
  const claimWithPreimage = useCallback(
    async (
      invoiceData: InvoiceData,
      preimage: string,
      name = invoiceData.username ?? ''
    ) => {
      if (claimingRef.current) return
      claimingRef.current = true
      setPaymentStatus('detected')
      const paidInvoice = { ...invoiceData, preimage }
      setPaid(paidInvoice)
      stashInvoice(paidInvoice)
      const forgetPayment = () => {
        sessionStorage.removeItem(PENDING_INVOICE_KEY)
        abortRef.current?.abort()
        setPaid(null)
      }
      const finishSuccess = (address: string) => {
        forgetPayment()
        setClaimed(address)
        setStep('success')
        onCreated()
      }
      try {
        const claimResult = await apiClient.post<{
          success: boolean
          lightningAddress?: string
        }>(`/api/invoices/${invoiceData.id}/claim`, {
          preimage,
          ...(name && { username: name })
        })
        if (claimResult.success) {
          finishSuccess(claimResult.lightningAddress ?? name)
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : tc.errors.claimFailed
        // The invoice was already claimed (e.g. a prior claim succeeded but its
        // response was lost to a dropped connection). The address exists and is
        // ours — treat as success rather than surfacing a scary error. The
        // server says which username it was claimed for.
        if (msg.toLowerCase().includes('already been claimed')) {
          const details =
            err instanceof ApiClientError
              ? (err.details as { username?: string } | undefined)
              : undefined
          finishSuccess(details?.username ?? name)
          return
        }
        toast.error(msg)
        if (
          err instanceof ApiClientError &&
          // Other 403s, such as closed registration, are not about the invoice.
          (err.status === 404 || msg.includes('Not authorized to claim'))
        ) {
          // Gone, or somebody else's: trying again cannot help.
          forgetPayment()
          setInvoice(null)
          setStep('username')
        } else if (msg.toLowerCase().includes('taken')) {
          // The payment stays good for another username.
          abortRef.current?.abort()
          setStep('username')
        } else if (err instanceof ApiClientError && err.status === 400) {
          // The proof was refused, so the invoice still counts as unpaid.
          setPaid(null)
          stashInvoice({ ...invoiceData, preimage: undefined })
          setInvoice(invoiceData)
          setPaymentStatus(isExpired(invoiceData) ? 'expired' : 'waiting')
          setStep('payment')
        } else {
          // Transient (likely network) claim failure — drop back to waiting so
          // the poller or a manual re-check can retry with the same preimage.
          setPaymentStatus('waiting')
        }
      } finally {
        claimingRef.current = false
      }
    },
    [apiClient, onCreated, tc]
  )

  const startLud21Polling = useCallback(
    (invoiceData: InvoiceData) => {
      if (!invoiceData.verify) return
      const controller = new AbortController()
      abortRef.current = controller

      // Poll for the FULL lifetime of the invoice rather than a fixed window.
      // A short hard timeout was the root cause of "I paid but nothing
      // happened": settlement that landed after the old 5-minute cutoff was
      // silently dropped even though the bolt11 was still valid.
      const msUntilExpiry =
        new Date(invoiceData.expiresAt).getTime() - Date.now()

      pollVerifyUrl(invoiceData.verify, {
        signal: controller.signal,
        timeout: Math.max(msUntilExpiry, 0)
      })
        .then(result => {
          if (result.settled && result.preimage) {
            void claimWithPreimage(invoiceData, result.preimage)
          }
        })
        .catch(err => {
          // Anything other than an explicit abort means the invoice ran out
          // its clock without settling — surface the expired state.
          if (err?.message !== 'Polling aborted') {
            setPaymentStatus('expired')
          }
        })
    },
    [claimWithPreimage]
  )

  const showInvoice = useCallback(
    (invoiceData: InvoiceData) => {
      // Persist before showing the QR so a refresh mid-payment can recover.
      stashInvoice(invoiceData)
      abortRef.current?.abort()
      claimingRef.current = false
      setInvoice(invoiceData)
      setPaymentStatus('waiting')
      startLud21Polling(invoiceData)
    },
    [startLud21Polling]
  )

  const mintInvoiceAndShowQr = useCallback(async () => {
    if (paid) {
      setStep('username')
      return
    }
    // Land on the payment step first: whatever happens next — a QR or a
    // failure — belongs there. Bouncing back to the username field on failure
    // (the old behaviour) left the user staring at the form with a toast that
    // had already faded, and no idea the instance wanted money at all.
    setMintError(null)
    setStep('payment')
    try {
      // An earlier invoice may be paid already, and is good for any username.
      const pending = invoice ?? readStash(pubkey)
      if (pending?.verify) {
        const last = await checkVerifyOnce(pending.verify).catch(() => null)
        if (last?.settled && last.preimage) {
          await claimWithPreimage(pending, last.preimage, username)
          return
        }
        if (!last && isExpired(pending)) {
          throw new Error(tc.errors.providerUnreachable)
        }
      }
      if (pending && !isExpired(pending)) {
        showInvoice({ ...pending, username })
        return
      }
      const result = await apiClient.post<InvoiceData | { free: true }>(
        '/api/invoices',
        { purpose: 'wallet-address', metadata: { username } }
      )
      if ('free' in result && result.free) {
        // Operator hasn't finished configuring paid mode — surface this
        // explicitly rather than silently looping on the free endpoint
        // which would also be unavailable.
        setMintError(tc.errors.paidIncomplete)
        return
      }
      showInvoice({ ...(result as InvoiceData), username, pubkey })
    } catch (err) {
      setMintError(
        err instanceof Error ? err.message : tc.errors.providerUnreachable
      )
    }
  }, [
    apiClient,
    claimWithPreimage,
    invoice,
    paid,
    pubkey,
    showInvoice,
    username,
    tc
  ])

  // Restore a pending invoice after a page refresh / reconnect. Runs once per
  // mount: if a live invoice is stashed, drop straight back onto the payment
  // step and resume polling so a user who already paid isn't stranded. An
  // expired one is asked about once, and dropped only when it was not paid.
  const restoreAttemptedRef = useRef(false)
  useEffect(() => {
    if (restoreAttemptedRef.current || !active) return
    restoreAttemptedRef.current = true
    const raw = sessionStorage.getItem(PENDING_INVOICE_KEY)
    const saved = readStash(pubkey)
    if (!saved) return
    try {
      if (saved.preimage) {
        setUsername(saved.username ?? '')
        setPaid(saved)
        return
      }
      if (isExpired(saved)) {
        if (!saved.verify) {
          sessionStorage.removeItem(PENDING_INVOICE_KEY)
          return
        }
        checkVerifyOnce(saved.verify).then(
          last => {
            if (last.settled && last.preimage) {
              setUsername(saved.username ?? '')
              void claimWithPreimage(saved, last.preimage)
            } else if (sessionStorage.getItem(PENDING_INVOICE_KEY) === raw) {
              sessionStorage.removeItem(PENDING_INVOICE_KEY)
            }
          },
          // Not reachable now: ask again on the next visit.
          () => {}
        )
        return
      }
      if (saved.username) setUsername(saved.username)
      setInvoice(saved)
      setPaymentStatus('waiting')
      setStep('payment')
      startLud21Polling(saved)
    } catch {
      sessionStorage.removeItem(PENDING_INVOICE_KEY)
    }
  }, [active, claimWithPreimage, pubkey, startLud21Polling])

  const handleSubmit = useCallback(
    async (e?: FormEvent) => {
      e?.preventDefault()
      if (formatError || !username || available === false) return
      setSubmitting(true)
      try {
        if (paid?.preimage) {
          await claimWithPreimage(paid, paid.preimage, username)
          return
        }
        // Happy path: direct create (paid mode off, or admin/operator bypass).
        await createAddress({ username })
        setClaimed(username)
        setStep('success')
        onCreated()
      } catch (err) {
        // Payment required → branch into invoice + QR flow instead of toast.
        if (err instanceof ApiClientError && err.status === 402) {
          await mintInvoiceAndShowQr()
          return
        }
        const msg = err instanceof Error ? err.message : tc.errors.createFailed
        toast.error(msg)
      } finally {
        setSubmitting(false)
      }
    },
    [
      available,
      claimWithPreimage,
      createAddress,
      formatError,
      mintInvoiceAndShowQr,
      onCreated,
      paid,
      username,
      tc
    ]
  )

  const handleCopy = useCallback(() => {
    if (!invoice?.bolt11) return
    const text = invoice.bolt11
    const onCopied = () => {
      setCopied(true)
      resetLater(() => setCopied(false), 2000)
    }
    void copyText(text).then(ok => {
      if (ok) onCopied()
      else toast.error(t.shared.qr.copyFailed)
    })
  }, [invoice, resetLater, t])

  /**
   * Pay the current invoice via a WebLN provider (Alby / similar). The
   * LUD-21 poller is what actually settles the claim — we don't race it
   * here; WebLN just pushes the payment so the user doesn't have to scan.
   */
  const handleWebLnPay = useCallback(async () => {
    if (!invoice?.bolt11) return
    const w = window as WebLnWindow
    if (!w.webln) return
    setPayingWithWallet(true)
    try {
      await w.webln.enable()
      const res = await w.webln.sendPayment(invoice.bolt11)
      // The extension returns the payment preimage — claim straight away
      // instead of waiting for the next poll tick. Falls back to the poller
      // if the extension didn't hand one back.
      if (res?.preimage) {
        await claimWithPreimage(invoice, res.preimage)
      }
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : tc.errors.walletPaymentFailed
      // Most common case: user clicked "reject" in the extension.
      if (!/reject|cancel|denied/i.test(msg)) toast.error(msg)
    } finally {
      setPayingWithWallet(false)
    }
  }, [claimWithPreimage, invoice, tc])

  /**
   * Manual settlement check — for "I paid but the screen didn't move", a lost
   * connection, or impatience. Does a one-shot LUD-21 verify and claims if the
   * payment has landed. Distinct from the background poller so the user always
   * has an explicit way to force a re-check.
   */
  const handleManualCheck = useCallback(async () => {
    if (!invoice?.verify) {
      toast.error(tc.errors.cantRecheck)
      return
    }
    setManualChecking(true)
    try {
      const result = await checkVerifyOnce(invoice.verify)
      if (result.settled && result.preimage) {
        await claimWithPreimage(invoice, result.preimage)
      } else {
        toast(tc.errors.noPaymentYet)
      }
    } catch {
      toast.error(tc.errors.verifierUnreachable)
    } finally {
      setManualChecking(false)
    }
  }, [claimWithPreimage, invoice, tc])

  // Cancelling the payment attempt returns to the username picker rather than
  // tearing down the whole flow. The stash stays: the invoice may be paid, so
  // the next username uses it before another one is made. Mirrors the dialog's
  // ESC / X / overlay behaviour on the payment step.
  const backFromPayment = useCallback(() => {
    abortRef.current?.abort()
    claimingRef.current = false
    setStep('username')
    setInvoice(null)
    setMintError(null)
    setPaymentStatus('waiting')
    setManualChecking(false)
  }, [])

  const submitDisabled =
    submitting ||
    creating ||
    checking ||
    !!formatError ||
    username.length === 0 ||
    available === false

  return {
    step,
    username,
    setUsername,
    available,
    checking,
    formatError,
    submitting,
    submitDisabled,
    alreadyPaid: paid !== null,
    domain,
    handleSubmit,
    invoice,
    mintError,
    paymentStatus,
    copied,
    hasWebLn,
    payingWithWallet,
    manualChecking,
    handleWebLnPay,
    handleCopy,
    handleManualCheck,
    mintInvoiceAndShowQr,
    backFromPayment,
    claimedAddress
  }
}
