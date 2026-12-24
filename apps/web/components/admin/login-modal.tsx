'use client'

import React, { useState, useEffect, useCallback, useMemo } from 'react'
import {
  KeyRound,
  Globe,
  AlertCircle,
  AlertTriangle,
  Fingerprint,
  ChevronLeft,
  ChevronRight,
  Mail,
  Sparkles
} from 'lucide-react'
import { toast } from 'sonner'
import { generateSecretKey } from 'nostr-tools/pure'
import { nip19 } from 'nostr-tools'
import { bytesToHex } from 'nostr-tools/utils'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription
} from '@/components/ui/dialog'
import { Separator } from '@/components/ui/separator'
import { Button } from '@/components/ui/button'
import { Alert } from '@/components/ui/alert'
import { Spinner } from '@/components/ui/spinner'
import { cn } from '@/lib/utils'
import { useAuth } from '@/components/admin/auth-context'
import {
  createNsecSigner,
  createBrowserSigner,
  hasBrowserExtension
} from '@/lib/client/nostr-signer'
import { PasskeyLoginButton } from '@/components/shared/passkey-login-button'
import { EmailLoginForm } from '@/components/shared/email-login-form'
import type { EmailLoginContext } from '@/lib/validation/schemas'
import { useSettings } from '@/lib/client/hooks/use-settings'
import { isPasskeySupported } from '@/lib/client/passkey-api'
import { SecretKeyReveal } from '@/components/shared/secret-key-reveal'
import {
  NostrConnectForm,
  type NostrSignerHandler
} from '@/components/shared/nostr-connect-form'
import { BrandLogotype } from '@/components/ui/brand-logotype'
import { trackEvent } from '@/lib/analytics/gtag'
import { AnalyticsEvent } from '@/lib/analytics/events'

interface LoginModalProps {
  open: boolean
  /** When provided, the dialog is dismissible (used on landing page). */
  onOpenChange?: (open: boolean) => void
  /** Called after successful login. Use for redirect, etc. */
  onSuccess?: () => void
}

type Step = LoginStep

/**
 * Login wizard steps. `choose` is the method picker; the rest are each
 * method's own screen. A detected extension connects straight from the picker.
 */
export type LoginStep =
  'choose' | 'email' | 'nostr' | 'nostr-create' | 'passkey'

const STEP_DESCRIPTIONS: Record<Step, string> = {
  choose: 'Choose how to sign in.',
  email: "We'll email you a sign-in link. New here? It creates your account.",
  nostr: 'Sign in with a Nostr key.',
  'nostr-create': 'We generated a new key for you.',
  passkey: 'Use a passkey — Face ID, Touch ID, or your screen lock.'
}

export function LoginModal({ open, onOpenChange, onSuccess }: LoginModalProps) {
  const dismissible = !!onOpenChange
  const [bunkerBusy, setBunkerBusy] = useState(false)
  const initialStep: Step = 'choose'
  const [step, setStep] = useState<Step>(initialStep)
  // The email step's hint is redundant once the "check your inbox" card shows.
  const [emailSent, setEmailSent] = useState(false)

  // The landing page keeps this modal mounted and toggles `open`; reset to the
  // first screen whenever it reopens so it never resurfaces mid-flow.
  // Adjusting state during render (React's recommended pattern for resetting on
  // a prop change) avoids the post-paint flash a reset effect would cause.
  const [prevOpen, setPrevOpen] = useState(open)
  if (open !== prevOpen) {
    setPrevOpen(open)
    if (open) {
      setStep(initialStep)
      setEmailSent(false)
      setBunkerBusy(false)
    }
  }

  // Back target: the two method screens return to the picker; the nsec
  // generator returns to the Nostr screen. No back on the initial step, and
  // never while the bunker QR is mid-connection.
  const backTo: Step | null =
    step === 'nostr-create' ? 'nostr' : step === initialStep ? null : 'choose'
  const showBack = backTo !== null && !bunkerBusy

  return (
    <Dialog open={open} onOpenChange={dismissible ? onOpenChange : undefined}>
      <DialogContent
        onInteractOutside={e => {
          if (!dismissible) e.preventDefault()
        }}
        onEscapeKeyDown={e => {
          if (!dismissible) e.preventDefault()
        }}
        aria-describedby="login-description"
      >
        {showBack && (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            onClick={() => {
              if (!backTo) return
              setStep(backTo)
              setEmailSent(false)
            }}
            aria-label="Back"
            className="absolute left-3.5 top-3.5 animate-fade text-muted-foreground before:absolute before:-inset-[5px] hover:text-foreground"
          >
            <ChevronLeft />
          </Button>
        )}

        <DialogHeader className="items-center pt-2 text-center">
          <BrandLogotype width={128} height={28} className="mb-3 h-7" />
          <DialogTitle className="text-2xl font-extrabold leading-tight tracking-[-0.03em]">
            Connect to LaWallet
          </DialogTitle>
          <DialogDescription
            id="login-description"
            className={cn(step === 'email' && emailSent && 'sr-only')}
          >
            {STEP_DESCRIPTIONS[step]}
          </DialogDescription>
        </DialogHeader>

        <LoginStepContent
          step={step}
          onStepChange={setStep}
          onBunkerBusyChange={setBunkerBusy}
          bunkerBusy={bunkerBusy}
          onEmailSentChange={setEmailSent}
          emailContext="admin"
        />
      </DialogContent>
    </Dialog>
  )
}

/**
 * The body of one login wizard step, without the dialog chrome — shared with
 * the landing claim dialog so both offer the same methods. Every method signs
 * in through `useAuth().login`; callers react to the status flip.
 */
export function LoginStepContent({
  step,
  onStepChange,
  bunkerBusy,
  onBunkerBusyChange,
  onEmailSentChange,
  emailContext,
  claimUsername
}: {
  step: LoginStep
  onStepChange: (step: LoginStep) => void
  bunkerBusy: boolean
  onBunkerBusyChange: (busy: boolean) => void
  onEmailSentChange?: (sent: boolean) => void
  emailContext: EmailLoginContext
  /** Carried in the magic link so the claim resumes after sign-in. */
  claimUsername?: string
}) {
  const [passkeySupported] = useState(() => isPasskeySupported())
  return (
    <>
      {step === 'choose' && (
        <ChooseMethodStep
          passkeySupported={passkeySupported}
          onPick={onStepChange}
        />
      )}
      {step === 'nostr' && (
        <NostrMethods
          bunkerBusy={bunkerBusy}
          onBunkerBusyChange={onBunkerBusyChange}
          onCreateNew={() => onStepChange('nostr-create')}
        />
      )}
      {step === 'email' && (
        <EmailLoginForm
          context={emailContext}
          claimUsername={claimUsername}
          onSentChange={onEmailSentChange}
        />
      )}
      {step === 'nostr-create' && <NostrCreateStep />}
      {step === 'passkey' && <PasskeyTab />}
    </>
  )
}

// ─── Step 1 · Choose method ────────────────────────────────────────────────

function ChooseMethodStep({
  passkeySupported,
  onPick
}: {
  passkeySupported: boolean
  onPick: (step: Step) => void
}) {
  const extensionAvailable = useBrowserExtensionDetected()
  const { connect, loading } = useExtensionLogin()
  const { data: settings } = useSettings()

  return (
    <div className="stagger-in flex flex-col gap-2.5">
      {extensionAvailable && (
        <MethodButton
          highlight
          icon={
            loading ? <Spinner size={16} className="text-current" /> : <Globe />
          }
          title="Extension"
          subtitle={
            loading ? 'Connecting…' : 'Alby, nos2x or another NIP-07 signer'
          }
          disabled={loading}
          onClick={connect}
        />
      )}
      {settings?.email_login_enabled === 'true' && (
        <MethodButton
          icon={<Mail />}
          title="Email"
          subtitle="Get a magic sign-in link"
          onClick={() => onPick('email')}
        />
      )}
      <MethodButton
        icon={<KeyRound />}
        title="Nostr"
        subtitle="Secret key, bunker, or a new key"
        onClick={() => onPick('nostr')}
      />
      {passkeySupported && (
        <MethodButton
          icon={<Fingerprint />}
          title="Passkey"
          subtitle="Syncs across your devices"
          onClick={() => onPick('passkey')}
        />
      )}
    </div>
  )
}

/**
 * A method row for the picker: a tall pill with the icon in a disc, a
 * title/subtitle, and a forward chevron. Glass by default; `highlight` is the
 * step's one primary (the one-tap extension path).
 */
function MethodButton({
  icon,
  title,
  subtitle,
  onClick,
  disabled,
  highlight
}: {
  icon: React.ReactNode
  title: string
  subtitle: string
  onClick: () => void
  disabled?: boolean
  /** Primary (tone) styling — the one-tap extension path. */
  highlight?: boolean
}) {
  return (
    <Button
      type="button"
      variant={highlight ? 'default' : 'secondary'}
      onClick={onClick}
      disabled={disabled}
      // Two lines of copy need more than a button's height. whitespace-normal
      // overrides the button base's `whitespace-nowrap`, and min-w-0 lets the
      // label shrink — otherwise a long subtitle's no-wrap min-content
      // stretches the dialog's grid track past its padding and pushes every
      // row off-centre on wide viewports.
      className="h-auto min-h-16 w-full justify-between gap-3 whitespace-normal py-2.5 pl-3 pr-4 text-left active:scale-[0.98]"
    >
      <span className="flex min-w-0 flex-1 items-center gap-3">
        <span
          className={cn(
            'flex size-10 shrink-0 items-center justify-center rounded-full [&_svg]:size-[18px]',
            highlight ? 'bg-black/15' : 'bg-white/8 text-tone-light'
          )}
        >
          {icon}
        </span>
        <span className="flex min-w-0 flex-col items-start gap-0.5">
          <span className="text-[15px] font-semibold leading-tight">
            {title}
          </span>
          <span
            className={cn(
              'text-[13px] font-normal leading-snug',
              highlight ? 'opacity-80' : 'text-muted-foreground'
            )}
          >
            {subtitle}
          </span>
        </span>
      </span>
      <ChevronRight
        className={cn(
          'size-4! shrink-0',
          highlight ? 'opacity-80' : 'text-subtle'
        )}
      />
    </Button>
  )
}

/** A field or step error: danger, always with its icon. */
function ErrorNote({
  children,
  className
}: {
  children: React.ReactNode
  className?: string
}) {
  return (
    <p
      role="alert"
      className={cn(
        'flex animate-field-in items-start gap-1.5 text-[13px] leading-snug text-danger',
        className
      )}
    >
      <AlertCircle className="mt-px size-4 shrink-0" />
      <span className="min-w-0">{children}</span>
    </p>
  )
}

/** The "keep your key safe" notice: warning, with its icon. */
function KeyNotice({ children }: { children: React.ReactNode }) {
  return (
    <Alert variant="warning" role="status">
      <AlertTriangle className="size-4" aria-hidden />
      <p className="text-[13px] leading-snug text-muted-foreground [&_strong]:font-semibold [&_strong]:text-foreground">
        {children}
      </p>
    </Alert>
  )
}

/** "New here?" between a step's main path and its create-an-account path. */
function OrDivider({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex items-center gap-3">
      <Separator className="flex-1" />
      <span className="text-xs text-subtle">{children}</span>
      <Separator className="flex-1" />
    </div>
  )
}

/** Connect handler for a detected NIP-07 extension (picker shortcut). */
function useExtensionLogin() {
  const { login } = useAuth()
  const [loading, setLoading] = useState(false)

  const connect = useCallback(async () => {
    setLoading(true)
    trackEvent(AnalyticsEvent.LOGIN_STARTED, { method: 'extension' })
    try {
      const signer = createBrowserSigner()
      await login(signer, 'extension')
    } catch (error) {
      trackEvent(AnalyticsEvent.LOGIN_FAILED, { method: 'extension' })
      toast.error(
        error instanceof Error
          ? error.message
          : 'Failed to connect with extension'
      )
    } finally {
      setLoading(false)
    }
  }, [login])

  return { connect, loading }
}

// ─── Nostr methods (extension / secret key / bunker) ───────────────────────

/**
 * Polls for a NIP-07 browser extension. Some extensions inject `window.nostr`
 * asynchronously, so we re-check for a few seconds after mount. The picker's
 * Extension option is only shown once one is detected.
 */
function useBrowserExtensionDetected(): boolean {
  const [detected, setDetected] = useState(() => hasBrowserExtension())

  useEffect(() => {
    if (detected) return

    const interval = setInterval(() => {
      if (hasBrowserExtension()) {
        setDetected(true)
        clearInterval(interval)
      }
    }, 500)
    const timeout = setTimeout(() => clearInterval(interval), 5000)

    return () => {
      clearInterval(interval)
      clearTimeout(timeout)
    }
  }, [detected])

  return detected
}

function NostrMethods({
  bunkerBusy,
  onBunkerBusyChange,
  onCreateNew
}: {
  bunkerBusy: boolean
  onBunkerBusyChange: (busy: boolean) => void
  onCreateNew: () => void
}) {
  const { login } = useAuth()
  // The form's credentials (third argument) are deliberately not forwarded:
  // this modal has never stored the key, so a reload asks for it again.
  const handleSigner = useCallback<NostrSignerHandler>(
    async (signer, method) => {
      trackEvent(AnalyticsEvent.LOGIN_STARTED, { method })
      try {
        await login(signer, method)
      } catch (error) {
        trackEvent(AnalyticsEvent.LOGIN_FAILED, { method })
        throw error
      }
    },
    [login]
  )

  return (
    <>
      <NostrConnectForm
        submitLabel="Sign in"
        loadingLabel="Signing in…"
        handleSigner={handleSigner}
        showExtension={false}
        onBusyChange={onBunkerBusyChange}
        signerAppLink
      />

      {/* Symmetric with the Passkey step's "New here?" — a first-class path to
          mint a fresh Nostr key. Hidden while a bunker sign-in settles. */}
      {!bunkerBusy && (
        <div className="mt-5 flex flex-col gap-3">
          <OrDivider>New to Nostr?</OrDivider>
          <Button variant="secondary" onClick={onCreateNew} className="w-full">
            <Sparkles />
            Generate a new key
          </Button>
        </div>
      )}
    </>
  )
}

// ─── Step 2a′ · Generate a new Nostr key ───────────────────────────────────

/**
 * Generates a fresh nsec client-side, makes the user reveal + acknowledge it,
 * then runs the standard NIP-98 → JWT login. Mirrors the wallet's
 * create-account flow; the key never leaves the browser. No redirect here —
 * the admin surfaces react to the auth-context status flip (same as every
 * other method in this modal).
 */
function NostrCreateStep() {
  const { login } = useAuth()
  const { nsec, hex } = useMemo(() => {
    const secretKey = generateSecretKey()
    return {
      nsec: nip19.nsecEncode(secretKey),
      hex: bytesToHex(secretKey)
    }
  }, [])

  const [confirmed, setConfirmed] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function handleContinue() {
    setError(null)
    setLoading(true)
    trackEvent(AnalyticsEvent.LOGIN_STARTED, { method: 'nsec', flow: 'create' })
    try {
      const signer = createNsecSigner(hex)
      // Persist the nsec so reloads silently rebuild the signer.
      await login(signer, 'nsec', { secret: nsec })
    } catch (err) {
      trackEvent(AnalyticsEvent.LOGIN_FAILED, {
        method: 'nsec',
        flow: 'create'
      })
      const message =
        err instanceof Error ? err.message : 'Failed to create account'
      setError(message)
      toast.error(message)
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <KeyNotice>
        Save this key somewhere safe — it&apos;s the only way back into your
        account and is <strong>never sent to the server</strong>.
      </KeyNotice>

      <SecretKeyReveal
        nsec={nsec}
        disabled={loading}
        confirmed={confirmed}
        onConfirmedChange={setConfirmed}
      />

      {error && <ErrorNote>{error}</ErrorNote>}

      <Button
        type="button"
        onClick={handleContinue}
        disabled={!confirmed || loading}
        className="w-full"
      >
        {loading ? (
          <>
            <Spinner size={16} className="text-current" />
            Creating account…
          </>
        ) : (
          'Continue'
        )}
      </Button>
    </div>
  )
}

// ─── Passkey Tab (WebAuthn) ────────────────────────────────────────────────

function PasskeyTab() {
  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm leading-relaxed text-muted-foreground">
        Your passkey syncs across your devices through iCloud Keychain or Google
        Password Manager. No keys to paste.
      </p>
      <PasskeyLoginButton
        mode="authenticate"
        className="w-full"
        showCrossDeviceHint
        surfaceCancel
      />

      {/* First-time visitors have no passkey to sign in with — this is the
          only entry point on the admin surface (the wallet has its own
          /wallet/create-passkey flow). Creating one derives a fresh Nostr
          identity from the passkey; claiming root then happens through the
          setup wizard as usual. */}
      <OrDivider>New here?</OrDivider>
      <PasskeyLoginButton
        mode="register"
        variant="secondary"
        label="Create a passkey account"
        className="w-full"
      />
    </div>
  )
}
