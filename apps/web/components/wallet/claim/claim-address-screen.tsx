'use client'

import { useCallback, useSyncExternalStore } from 'react'
import { useRouter } from 'next/navigation'
import {
  AlertCircle,
  Check,
  Clock,
  Copy,
  Lock,
  RefreshCw,
  Wallet
} from 'lucide-react'
import { QRCodeSVG } from '@/components/ui/qr-code'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Spinner } from '@/components/ui/spinner'
import { ScreenHeader } from '@/components/wallet/shared/screen-header'
import { SuccessHeroCard } from '@/components/wallet/new-address-dialog'
import { useNewAddressFlow } from '@/components/wallet/claim/use-new-address-flow'
import { useAuth } from '@/components/admin/auth-context'
import { useSettings } from '@/lib/client/hooks/use-settings'
import { Role } from '@/lib/auth/permissions'
import { invalidateApiPath } from '@/lib/client/hooks/use-api'
import {
  readActivationBonus,
  serverActivationBonus,
  subscribeActivationBonus
} from '@/lib/client/activation-bonus-notice'
import { useT } from '@/lib/client/i18n'
import { cn } from '@/lib/utils'

/**
 * Full-screen, mobile-first "claim a lightning address" flow for the wallet.
 * Shares its entire state machine with the admin `NewAddressDialog` via
 * `useNewAddressFlow`; only the chrome differs (a `ScreenHeader` + bottom-pinned
 * CTA instead of a modal). Reached from the home-screen and Receive CTAs at
 * `/wallet/claim-username`. On completion it returns to `/wallet`, where the
 * newly claimed address now shows in place of the claim prompt.
 */
export function ClaimAddressScreen({
  fromActivate = false,
  freeBonus = false,
  initialUsername
}: {
  fromActivate?: boolean
  freeBonus?: boolean
  /** Prefill from the landing-page claim dialog (`?username=`). */
  initialUsername?: string
}) {
  const router = useRouter()
  const tc = useT().claim
  const storedBonus = useSyncExternalStore(
    subscribeActivationBonus,
    readActivationBonus,
    serverActivationBonus
  )
  const cardBonus = fromActivate ? storedBonus : null

  // Refresh the endpoints the home screen reads so it shows the new address
  // (and drops the claim CTA) on return. The free path's create mutation
  // already invalidates these, but the paid claim route doesn't — invalidating
  // here covers both without depending on which path completed.
  const handleCreated = useCallback(() => {
    invalidateApiPath('/api/users/me')
    invalidateApiPath('/api/wallet/addresses')
  }, [])

  const flow = useNewAddressFlow({
    active: true,
    initialUsername: initialUsername?.toLowerCase(),
    onCreated: handleCreated
  })

  // Only the first step: an invoice that was already issued can still be paid.
  const { role } = useAuth()
  const { data: settings } = useSettings()
  const closed =
    flow.step === 'username' &&
    settings?.registration_user_enabled === 'false' &&
    role !== Role.ADMIN

  function goToWallet() {
    router.replace('/wallet')
  }

  function handleBack() {
    // Cancelling the payment attempt drops back to the username picker;
    // otherwise leave the flow entirely — except after card activation,
    // where claiming an address is required and there is no dismiss.
    if (flow.step === 'payment') {
      flow.backFromPayment()
      return
    }
    if (fromActivate) return
    goToWallet()
  }

  const showHeader =
    flow.step !== 'success' && !(fromActivate && flow.step === 'username')

  // One state at a time under the field, each with its icon and its word.
  const usernameState = flow.formatError
    ? 'error'
    : flow.checking
      ? 'checking'
      : flow.available === false
        ? 'error'
        : flow.available === true
          ? 'valid'
          : 'idle'

  return (
    <div className="flex flex-1 flex-col">
      {showHeader && (
        <ScreenHeader
          title={flow.step === 'payment' ? tc.paymentTitle : tc.headerTitle}
          closeStyle={flow.step === 'username'}
          onBack={handleBack}
        />
      )}

      {closed && (
        <div className="flex flex-1 animate-fade flex-col items-center justify-center gap-6 px-4 pb-6 text-center">
          <span className="flex size-16 items-center justify-center rounded-full bg-white/8 text-muted-foreground">
            <Lock className="size-7" aria-hidden />
          </span>
          <div className="flex flex-col gap-2">
            <h1 className="text-2xl font-bold tracking-tight text-foreground">
              {tc.closedTitle}
            </h1>
            <p className="max-w-xs text-[15px] leading-relaxed text-muted-foreground">
              {tc.closedBody}
            </p>
          </div>
          <Button size="lg" className="w-full" onClick={goToWallet}>
            {tc.goToWallet}
          </Button>
        </div>
      )}

      {flow.step === 'username' && !closed && (
        <form
          onSubmit={flow.handleSubmit}
          className="flex flex-1 flex-col justify-between gap-8 px-4 pb-6 pt-2"
        >
          <div className="flex flex-col gap-8 pt-6">
            <div className="flex flex-col gap-3">
              <h1 className="lw-headline text-foreground">{tc.heading}</h1>
              <p className="text-base leading-relaxed text-muted-foreground">
                {flow.alreadyPaid
                  ? tc.introPaid
                  : fromActivate
                    ? freeBonus
                      ? tc.introActivateFree
                      : tc.introActivate
                    : tc.intro}
              </p>
              {cardBonus != null && (
                <p className="flex items-center gap-2 text-sm font-medium text-success">
                  <Check className="size-4 shrink-0" aria-hidden />
                  {tc.cardBonus(cardBonus.toLocaleString('en-US'))}
                </p>
              )}
            </div>

            <div className="flex flex-col gap-2">
              <Label
                htmlFor="username"
                className="text-[13px] font-medium text-muted-foreground"
              >
                {tc.username}
              </Label>
              {/* One field for the whole address: the username is typed, the
              domain is given. The rim reports the state while typing. */}
              <div
                className={cn(
                  'lw-field flex h-14 items-center gap-1 rounded-xl px-4',
                  usernameState === 'valid' &&
                    'inset-ring-[1.5px]! inset-ring-success/60',
                  usernameState === 'error' &&
                    'inset-ring-[1.5px]! ring-4! inset-ring-danger ring-danger/18'
                )}
              >
                <input
                  id="username"
                  autoFocus
                  value={flow.username}
                  onChange={e => flow.setUsername(e.target.value.toLowerCase())}
                  placeholder="satoshi"
                  maxLength={16}
                  autoComplete="off"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  aria-invalid={usernameState === 'error' || undefined}
                  aria-describedby="username-status"
                  className="h-full min-w-0 flex-1 bg-transparent text-lg font-medium text-foreground outline-none placeholder:font-normal placeholder:text-subtle"
                />
                <span className="shrink-0 truncate text-base text-muted-foreground">
                  @{flow.domain}
                </span>
                {usernameState === 'valid' && (
                  <Check
                    className="ml-1.5 size-5 shrink-0 animate-pop text-success"
                    aria-hidden
                  />
                )}
                {usernameState === 'error' && (
                  <AlertCircle
                    className="ml-1.5 size-5 shrink-0 animate-pop text-danger"
                    aria-hidden
                  />
                )}
              </div>
              <p
                id="username-status"
                className="flex min-h-5 items-center gap-1.5 text-[13px]"
              >
                {flow.formatError ? (
                  <span className="text-danger">{flow.formatError}</span>
                ) : flow.checking ? (
                  <>
                    <Spinner size={12} className="text-muted-foreground" />
                    <span className="text-muted-foreground">
                      {tc.checkingAvailability}
                    </span>
                  </>
                ) : flow.available === false ? (
                  <span className="text-danger">{tc.taken}</span>
                ) : flow.available === true ? (
                  <span className="font-medium text-success">
                    {tc.available}
                  </span>
                ) : (
                  <span className="text-subtle">{tc.usernameHint}</span>
                )}
              </p>
            </div>
          </div>

          <Button
            type="submit"
            size="lg"
            className="w-full"
            disabled={flow.submitDisabled}
          >
            {flow.submitting && <Spinner size={16} className="text-current" />}
            {flow.submitting ? tc.claiming : tc.claimAddress}
          </Button>
        </form>
      )}

      {flow.step === 'payment' && !flow.invoice && (
        <div className="flex flex-1 flex-col items-center justify-center gap-6 px-4 pb-6 text-center">
          {flow.mintError ? (
            <>
              <span className="flex size-16 items-center justify-center rounded-full bg-danger/14 text-danger">
                <AlertCircle className="size-7" aria-hidden />
              </span>
              <div className="flex flex-col gap-2">
                <h1 className="text-2xl font-bold tracking-tight text-foreground">
                  {tc.paymentFailedTitle}
                </h1>
                <p className="text-[15px] leading-relaxed text-muted-foreground">
                  {tc.paymentFailedBody(`${flow.username}@${flow.domain}`)}
                </p>
              </div>
              <p className="text-sm text-subtle">{flow.mintError}</p>
              <Button
                size="lg"
                className="w-full"
                onClick={() => flow.mintInvoiceAndShowQr()}
              >
                <RefreshCw />
                {tc.tryAgain}
              </Button>
            </>
          ) : (
            <div className="flex items-center gap-2.5 text-[15px] text-muted-foreground">
              <Spinner size={16} className="text-muted-foreground" />
              {tc.generatingInvoice}
            </div>
          )}
        </div>
      )}

      {flow.step === 'payment' && flow.invoice && (
        <div className="flex flex-1 flex-col gap-6 px-4 pb-6 pt-4">
          <div className="flex flex-col gap-2 text-center">
            <h1 className="lw-balance text-[40px] text-foreground">
              {tc.payAmount(flow.invoice.amountSats)}
            </h1>
            <p className="text-[15px] text-muted-foreground">
              {tc.toClaim}{' '}
              <span className="font-medium text-foreground">
                {flow.username}@{flow.domain}
              </span>
            </p>
          </div>

          {flow.paymentStatus === 'expired' ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-6 text-center">
              <span className="flex size-16 items-center justify-center rounded-full bg-white/8 text-muted-foreground">
                <Clock className="size-7" aria-hidden />
              </span>
              <p className="max-w-xs text-[15px] leading-relaxed text-muted-foreground">
                {tc.invoiceExpired}
              </p>
              <Button onClick={() => flow.mintInvoiceAndShowQr()}>
                <RefreshCw />
                {tc.newInvoice}
              </Button>
            </div>
          ) : (
            <>
              <div className="flex justify-center">
                <div className="animate-pop rounded-3xl bg-white p-4">
                  <QRCodeSVG
                    value={flow.invoice.bolt11}
                    size={224}
                    level="M"
                    marginSize={0}
                  />
                </div>
              </div>

              <div className="flex min-h-11 flex-col items-center justify-center gap-1">
                {flow.paymentStatus === 'waiting' && (
                  <>
                    <div className="flex items-center justify-center gap-2 text-sm text-muted-foreground">
                      {/* One spinner at a time: a manual check takes it over. */}
                      {!flow.manualChecking && (
                        <Spinner size={12} className="text-muted-foreground" />
                      )}
                      {tc.waitingPayment}
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="text-tone-light"
                      onClick={flow.handleManualCheck}
                      disabled={flow.manualChecking}
                    >
                      {flow.manualChecking ? (
                        <Spinner size={12} className="text-current" />
                      ) : (
                        <RefreshCw />
                      )}
                      {flow.manualChecking ? tc.checking : tc.checkNow}
                    </Button>
                  </>
                )}
                {flow.paymentStatus === 'detected' && (
                  <div className="flex animate-pop items-center justify-center gap-2 text-sm font-medium text-success">
                    <Check className="size-4" aria-hidden />
                    {tc.detected}
                  </div>
                )}
              </div>

              <div className="mt-auto flex flex-col gap-3">
                {flow.hasWebLn && (
                  <Button
                    type="button"
                    size="lg"
                    className="w-full"
                    onClick={flow.handleWebLnPay}
                    disabled={
                      flow.payingWithWallet || flow.paymentStatus === 'detected'
                    }
                  >
                    {flow.payingWithWallet ? (
                      <Spinner size={16} className="text-current" />
                    ) : (
                      <Wallet />
                    )}
                    {flow.payingWithWallet
                      ? tc.confirmInWallet
                      : tc.payWithWallet}
                  </Button>
                )}
                <Button
                  type="button"
                  variant="secondary"
                  className="w-full"
                  onClick={flow.handleCopy}
                >
                  {flow.copied ? <Check className="text-success" /> : <Copy />}
                  {flow.copied ? tc.copied : tc.copyInvoice}
                </Button>
              </div>
            </>
          )}
        </div>
      )}

      {flow.step === 'success' && flow.claimedAddress && (
        <div className="flex flex-1 animate-fade-in flex-col items-center justify-between gap-8 px-4 pb-6 pt-12 text-center">
          <div className="flex w-full flex-col items-center gap-8">
            <div className="flex flex-col gap-3">
              <h1 className="lw-headline text-foreground">{tc.claimedTitle}</h1>
              <p className="text-base leading-relaxed text-muted-foreground">
                {tc.claimedBody}
              </p>
            </div>
            <SuccessHeroCard address={flow.claimedAddress} />
          </div>

          <Button onClick={goToWallet} size="lg" className="w-full">
            {tc.goToWallet}
          </Button>
        </div>
      )}
    </div>
  )
}
