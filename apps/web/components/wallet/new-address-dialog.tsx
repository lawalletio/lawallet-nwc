'use client'

import React, { useEffect, useRef, useCallback } from 'react'
import { useRouter } from 'next/navigation'
import { ArrowRight, Check, Copy, RefreshCw, Wallet, X } from 'lucide-react'
import { QRCodeSVG } from '@/components/ui/qr-code'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { BrandSymbol } from '@/components/ui/brand-symbol'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Spinner } from '@/components/ui/spinner'
import { useNewAddressFlow } from '@/components/wallet/claim/use-new-address-flow'
import { useT } from '@/lib/client/i18n'

interface NewAddressDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  onCreated: () => void
  initialUsername?: string
  onSuccessAction?: (address: string) => void
  /**
   * When set, the success step shows the celebratory card for this many
   * milliseconds with no action button, then fires `onSuccessAutoAdvance`.
   * Used by the new-user first-address flow to flash the modal then route to
   * the dashboard. Takes precedence over the Configure button / `onSuccessAction`.
   */
  successAutoAdvanceMs?: number
  onSuccessAutoAdvance?: () => void
}

/**
 * The claimed address, shown on the success step. The brand's hero in small:
 * the page tone as a dome of light from the top of the card, the `@` symbol
 * as a tilted watermark, and the address in a tinted pill that pops in last.
 * Everything plays once; nothing loops.
 */
export function SuccessHeroCard({ address }: { address: string }) {
  const [name, domainPart] = address.includes('@')
    ? [address.split('@')[0], `@${address.split('@').slice(1).join('@')}`]
    : [address, '']

  return (
    <div className="lw-card relative w-full animate-fade overflow-hidden rounded-2xl">
      {/* A fixed aspect so the composition renders predictably regardless of
          the dialog's content width. */}
      <div className="relative grid aspect-video w-full place-items-center">
        <div
          aria-hidden
          className="pointer-events-none absolute inset-0 bg-[radial-gradient(120%_95%_at_50%_0%,rgb(var(--lw-tone-rgb)/0.32),transparent_70%)]"
        />
        <BrandSymbol
          name="address"
          className="pointer-events-none absolute size-[82%] -rotate-10 text-tone-light opacity-10"
        />
        <div className="lw-tint relative inline-flex max-w-[88%] animate-pop items-center rounded-pill px-5 py-2.5 text-lg font-semibold [animation-delay:140ms]">
          <span className="truncate text-foreground">{name}</span>
          {domainPart && (
            <span className="shrink-0 text-tone-light">{domainPart}</span>
          )}
        </div>
      </div>
    </div>
  )
}

/**
 * Username chooser for a new lightning address. The whole flow (availability
 * check, paid-registration invoice/QR, success) lives in `useNewAddressFlow`
 * so the same logic backs the full-screen wallet claim screen; this component
 * is just the modal presentation of it.
 */
export function NewAddressDialog({
  open,
  onOpenChange,
  onCreated,
  initialUsername = '',
  onSuccessAction,
  successAutoAdvanceMs,
  onSuccessAutoAdvance
}: NewAddressDialogProps) {
  const router = useRouter()
  const t = useT()
  const tc = t.claim
  const {
    step,
    username,
    setUsername,
    available,
    checking,
    formatError,
    submitting,
    submitDisabled,
    alreadyPaid,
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
  } = useNewAddressFlow({ active: open, initialUsername, onCreated })

  const configureButtonRef = useRef<HTMLButtonElement | null>(null)

  // Optional auto-advance: when the caller treats the success step as a brief
  // confirmation (the new-user first-address flow), hold the hero card for
  // `successAutoAdvanceMs` then fire `onSuccessAutoAdvance`. Kept in a ref so a
  // parent re-render with a fresh callback identity doesn't restart the timer.
  const autoAdvanceRef = useRef(onSuccessAutoAdvance)
  useEffect(() => {
    autoAdvanceRef.current = onSuccessAutoAdvance
  }, [onSuccessAutoAdvance])
  useEffect(() => {
    if (step !== 'success' || !successAutoAdvanceMs) return
    const timer = setTimeout(
      () => autoAdvanceRef.current?.(),
      successAutoAdvanceMs
    )
    return () => clearTimeout(timer)
  }, [step, successAutoAdvanceMs])

  useEffect(() => {
    if (step !== 'success' || !claimedAddress || successAutoAdvanceMs) return
    configureButtonRef.current?.focus()
  }, [claimedAddress, step, successAutoAdvanceMs])

  // On the payment step, ESC / X / overlay-click should *go back* to the
  // username picker instead of dismissing the whole dialog — the user is
  // cancelling the payment attempt, not the whole "new address" flow.
  function handleOpenChange(next: boolean) {
    if (!next && step === 'payment') {
      backFromPayment()
      return
    }
    onOpenChange(next)
  }

  const handleConfigureSuccess = useCallback(() => {
    if (!claimedAddress) return
    if (onSuccessAction) {
      onSuccessAction(claimedAddress)
      return
    }
    const justUsername = claimedAddress.split('@')[0]
    onOpenChange(false)
    router.push(`/admin/addresses/${encodeURIComponent(justUsername)}`)
  }, [claimedAddress, onOpenChange, onSuccessAction, router])

  function handleDialogKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (step !== 'success' || !claimedAddress || successAutoAdvanceMs) return
    if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
    event.preventDefault()
    event.stopPropagation()
    handleConfigureSuccess()
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent onKeyDown={handleDialogKeyDown}>
        {step === 'username' && (
          <form onSubmit={handleSubmit} className="relative space-y-6">
            {/* The page tone as light, from the top of the dialog. */}
            <div
              aria-hidden
              className="pointer-events-none absolute -inset-x-[26px] -top-[26px] h-44 bg-[radial-gradient(ellipse_70%_100%_at_50%_0%,rgb(var(--lw-tone-rgb)/0.24),transparent_70%)]"
            />

            <DialogHeader className="relative items-center space-y-4 text-center sm:text-center">
              <span className="lw-tint grid size-14 animate-pop place-items-center rounded-lg text-tone-light">
                <BrandSymbol name="address" className="size-7" />
              </span>
              <div className="space-y-2">
                <DialogTitle className="text-[22px] font-extrabold tracking-tight">
                  {tc.dialog.title}
                </DialogTitle>
                <DialogDescription>
                  {alreadyPaid ? tc.introPaid : tc.dialog.subtitle}
                </DialogDescription>
              </div>
            </DialogHeader>

            <div className="relative space-y-2">
              <Label htmlFor="username" className="sr-only">
                {tc.username}
              </Label>
              {/* One field for the name and its domain: the wrapper carries
                  the brand's focus line and halo, the input inside is bare. */}
              <div className="lw-field flex h-14 items-center rounded-xl pl-4 pr-3 has-[input[aria-invalid=true]]:inset-ring-[1.5px] has-[input[aria-invalid=true]]:inset-ring-danger">
                <input
                  id="username"
                  autoFocus
                  autoComplete="off"
                  spellCheck={false}
                  value={username}
                  onChange={e => setUsername(e.target.value.toLowerCase())}
                  placeholder="satoshi"
                  maxLength={16}
                  aria-invalid={
                    Boolean(formatError) || available === false || undefined
                  }
                  className="h-full min-w-0 flex-1 bg-transparent text-lg font-medium text-foreground outline-none placeholder:font-normal placeholder:text-subtle"
                />
                <span className="max-w-[55%] shrink truncate text-lg text-muted-foreground">
                  @{domain}
                </span>
                <span className="ml-2 grid size-6 shrink-0 place-items-center">
                  {checking ? (
                    <Spinner size={16} />
                  ) : formatError || available === false ? (
                    <X className="size-4 text-danger" aria-hidden />
                  ) : available === true ? (
                    <Check
                      className="size-4 animate-pop text-success"
                      aria-hidden
                    />
                  ) : null}
                </span>
              </div>
              <p className="min-h-5 px-1 text-[13px]">
                {formatError ? (
                  <span className="text-danger">{formatError}</span>
                ) : checking ? (
                  <span className="text-muted-foreground">
                    {tc.checkingAvailability}
                  </span>
                ) : available === false ? (
                  <span className="text-danger">{tc.taken}</span>
                ) : available === true ? (
                  <span className="text-success">{tc.available}</span>
                ) : (
                  <span className="text-muted-foreground">
                    {tc.usernameHint}
                  </span>
                )}
              </p>
            </div>

            <Button
              type="submit"
              size="lg"
              className="group relative w-full"
              disabled={submitDisabled}
            >
              {submitting ? (
                <>
                  <Spinner size={16} />
                  {tc.dialog.creating}
                </>
              ) : (
                <>
                  {tc.dialog.create}
                  <ArrowRight className="transition-transform group-hover:translate-x-0.5" />
                </>
              )}
            </Button>
          </form>
        )}

        {step === 'payment' && !invoice && (
          <div className="space-y-6">
            <DialogHeader className="space-y-2 text-center sm:text-center">
              <DialogTitle className="text-center">
                {mintError ? tc.paymentFailedTitle : tc.dialog.preparingPayment}
              </DialogTitle>
              <DialogDescription className="text-center">
                {mintError
                  ? tc.paymentFailedBody(`${username}@${domain}`)
                  : tc.generatingInvoice}
              </DialogDescription>
            </DialogHeader>

            {mintError ? (
              <div className="flex flex-col items-center gap-5 text-center">
                <Alert variant="destructive" className="text-left">
                  <X className="size-4" aria-hidden />
                  <AlertDescription className="wrap-break-word text-foreground">
                    {mintError}
                  </AlertDescription>
                </Alert>
                <div className="flex flex-wrap justify-center gap-2">
                  <Button variant="secondary" onClick={backFromPayment}>
                    {t.common.back}
                  </Button>
                  <Button onClick={() => mintInvoiceAndShowQr()}>
                    <RefreshCw />
                    {tc.tryAgain}
                  </Button>
                </div>
              </div>
            ) : (
              <div className="flex justify-center py-8">
                <Spinner size={24} />
              </div>
            )}
          </div>
        )}

        {step === 'payment' && invoice && (
          <div className="space-y-6">
            <DialogHeader className="space-y-2 text-center sm:text-center">
              <DialogTitle className="text-center tabular-nums">
                {tc.payAmount(invoice.amountSats)}
              </DialogTitle>
              <DialogDescription className="text-center">
                {tc.toClaim}{' '}
                <span className="font-medium text-foreground">
                  {username}@{domain}
                </span>
              </DialogDescription>
            </DialogHeader>

            {paymentStatus === 'expired' ? (
              // Invoice ran out its clock without settling. Drop the QR so a
              // stale code can't be paid into a void, and offer a fresh one.
              <div className="flex flex-col items-center gap-5 py-2 text-center">
                <p className="text-sm text-muted-foreground">
                  {tc.invoiceExpired}
                </p>
                <Button onClick={() => mintInvoiceAndShowQr()}>
                  <RefreshCw />
                  {tc.newInvoice}
                </Button>
              </div>
            ) : (
              <>
                {/* QR centered in a fixed-width frame so the layout stays
                    stable regardless of the dialog's content width. */}
                <div className="flex justify-center">
                  <div className="animate-pop rounded-2xl bg-white p-4">
                    <QRCodeSVG
                      value={invoice.bolt11}
                      size={224}
                      level="M"
                      marginSize={0}
                    />
                  </div>
                </div>

                <div className="flex flex-col gap-2">
                  {hasWebLn && (
                    <Button
                      type="button"
                      className="w-full"
                      onClick={handleWebLnPay}
                      disabled={
                        payingWithWallet || paymentStatus === 'detected'
                      }
                    >
                      {payingWithWallet ? <Spinner size={16} /> : <Wallet />}
                      {payingWithWallet ? tc.confirmInWallet : tc.payWithWallet}
                    </Button>
                  )}
                  <Button
                    type="button"
                    variant="secondary"
                    className="w-full"
                    onClick={handleCopy}
                  >
                    {copied ? <Check /> : <Copy />}
                    {copied ? tc.copied : tc.copyInvoice}
                  </Button>
                </div>

                <div className="flex min-h-5 flex-col items-center gap-2">
                  {paymentStatus === 'waiting' && (
                    <>
                      <div className="flex items-center justify-center gap-2 text-[13px] text-muted-foreground">
                        <Spinner size={12} />
                        {tc.waitingPayment}
                      </div>
                      <Button
                        type="button"
                        variant="ghost"
                        onClick={handleManualCheck}
                        disabled={manualChecking}
                      >
                        {/* The waiting line above already turns: this one
                            swaps its label, not a second spinner. */}
                        <RefreshCw />
                        {manualChecking ? tc.checking : tc.checkNow}
                      </Button>
                    </>
                  )}
                  {paymentStatus === 'detected' && (
                    <div className="flex animate-pop items-center justify-center gap-2 text-sm font-medium text-success">
                      <Check className="size-4" aria-hidden />
                      {tc.detected}
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        )}

        {step === 'success' && claimedAddress && (
          <div className="space-y-5">
            <DialogHeader>
              <DialogTitle>{tc.dialog.registeredTitle}</DialogTitle>
              <DialogDescription>{tc.dialog.registeredBody}</DialogDescription>
            </DialogHeader>

            <SuccessHeroCard address={claimedAddress} />

            {successAutoAdvanceMs ? (
              <div className="flex items-center justify-center gap-2 text-[13px] text-muted-foreground">
                <Spinner size={12} />
                {tc.dialog.redirecting}
              </div>
            ) : (
              <DialogFooter className="flex-row justify-end space-x-2">
                <Button
                  ref={configureButtonRef}
                  type="button"
                  onClick={handleConfigureSuccess}
                >
                  {tc.dialog.configure}
                </Button>
              </DialogFooter>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
