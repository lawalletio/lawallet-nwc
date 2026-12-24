'use client'

import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react'
import {
  Key,
  KeyRound,
  Globe,
  Plug,
  Eye,
  EyeOff,
  AlertCircle,
  AlertTriangle,
  Check,
  Fingerprint,
  QrCode,
  Copy,
  Link,
  RefreshCw,
  Smartphone,
  ChevronLeft,
  ChevronRight,
  Mail,
  Sparkles
} from 'lucide-react'
import { QRCodeSVG } from '@/components/ui/qr-code'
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
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs'
import { Separator } from '@/components/ui/separator'
import { Button } from '@/components/ui/button'
import { Alert } from '@/components/ui/alert'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Spinner } from '@/components/ui/spinner'
import { useIsMobile } from '@/components/ui/use-mobile'
import { cn } from '@/lib/utils'
import { useAuth } from '@/components/admin/auth-context'
import {
  createNsecSigner,
  createBrowserSigner,
  createBunkerSigner,
  createNostrConnectSigner,
  hasBrowserExtension
} from '@/lib/client/nostr-signer'
import { PasskeyLoginButton } from '@/components/shared/passkey-login-button'
import { EmailLoginForm } from '@/components/shared/email-login-form'
import type { EmailLoginContext } from '@/lib/validation/schemas'
import { useSettings } from '@/lib/client/hooks/use-settings'
import { isPasskeySupported } from '@/lib/client/passkey-api'
import { SecretKeyReveal } from '@/components/shared/secret-key-reveal'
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
type BunkerConnectionStatus = 'generating' | 'waiting' | 'connecting' | 'error'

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
  return (
    <Tabs defaultValue="nsec" className="w-full">
      {!bunkerBusy && (
        <TabsList className="grid w-full grid-cols-2">
          <TabsTrigger value="nsec">
            <Key className="size-4" />
            Secret key
          </TabsTrigger>
          <TabsTrigger value="bunker">
            <Plug className="size-4" />
            Bunker
          </TabsTrigger>
        </TabsList>
      )}

      <TabsContent value="nsec">
        <NsecTab />
      </TabsContent>
      <TabsContent value="bunker">
        <BunkerTab onBusyChange={onBunkerBusyChange} />
      </TabsContent>

      {/* Symmetric with the Passkey step's "New here?" — a first-class path to
          mint a fresh Nostr key. Hidden during the bunker QR takeover. */}
      {!bunkerBusy && (
        <div className="mt-5 flex flex-col gap-3">
          <OrDivider>New to Nostr?</OrDivider>
          <Button variant="secondary" onClick={onCreateNew} className="w-full">
            <Sparkles />
            Generate a new key
          </Button>
        </div>
      )}
    </Tabs>
  )
}

// ─── Nsec Tab ──────────────────────────────────────────────────────────────

function NsecTab() {
  const { login } = useAuth()
  const [nsec, setNsec] = useState('')
  const [showKey, setShowKey] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    setError(null)
    setLoading(true)
    trackEvent(AnalyticsEvent.LOGIN_STARTED, { method: 'nsec' })

    try {
      const signer = createNsecSigner(nsec)
      await login(signer, 'nsec')
    } catch (err) {
      trackEvent(AnalyticsEvent.LOGIN_FAILED, { method: 'nsec' })
      const message = err instanceof Error ? err.message : 'Failed to login'
      setError(message)
      toast.error(message)
    } finally {
      setLoading(false)
    }
  }

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-4">
      <div className="space-y-2">
        <Label htmlFor="nsec-input">Private key (nsec or hex)</Label>
        <div className="relative">
          <Input
            id="nsec-input"
            type={showKey ? 'text' : 'password'}
            placeholder="nsec or hex private key..."
            value={nsec}
            onChange={e => {
              setNsec(e.target.value)
              setError(null)
            }}
            className="pr-12"
            aria-invalid={error ? true : undefined}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
          />
          <button
            type="button"
            onClick={() => setShowKey(!showKey)}
            aria-label={showKey ? 'Hide key' : 'Show key'}
            className="absolute right-0.5 top-1/2 flex size-11 -translate-y-1/2 items-center justify-center rounded-full text-muted-foreground transition-colors hover:text-foreground"
            tabIndex={-1}
          >
            {showKey ? (
              <EyeOff className="size-4" />
            ) : (
              <Eye className="size-4" />
            )}
          </button>
        </div>
        {error && <ErrorNote>{error}</ErrorNote>}
      </div>

      <KeyNotice>
        Your key is used locally for signing and is{' '}
        <strong>never sent to the server</strong>. For better security, consider
        using a browser extension or NsecBunker.
      </KeyNotice>

      <Button
        type="submit"
        disabled={!nsec.trim() || loading}
        className="w-full"
      >
        {loading ? (
          <>
            <Spinner size={16} className="text-current" />
            Signing in…
          </>
        ) : (
          <>
            <Key />
            Sign in
          </>
        )}
      </Button>
    </form>
  )
}

// ─── Bunker Tab (NIP-46) ──────────────────────────────────────────────────

function BunkerTab({
  onBusyChange
}: {
  onBusyChange?: (busy: boolean) => void
}) {
  const [mode, setMode] = useState<'qr' | 'paste'>('qr')
  const [qrStatus, setQrStatus] = useState<BunkerConnectionStatus>('generating')
  const [pasteLoading, setPasteLoading] = useState(false)
  const busy = pasteLoading || (mode === 'qr' && qrStatus === 'connecting')

  useEffect(() => {
    onBusyChange?.(busy)
    return () => onBusyChange?.(false)
  }, [busy, onBusyChange])

  return (
    <div className="flex flex-col gap-4">
      {!busy && (
        <div className="flex gap-1 rounded-pill bg-white/6 p-1 inset-ring inset-ring-white/10">
          {(
            [
              { value: 'qr', label: 'Show QR', icon: QrCode },
              { value: 'paste', label: 'Paste URL', icon: Link }
            ] as const
          ).map(option => (
            <button
              key={option.value}
              type="button"
              aria-pressed={mode === option.value}
              onClick={() => setMode(option.value)}
              className={cn(
                'flex h-9 flex-1 items-center justify-center gap-1.5 rounded-pill text-[13px] font-semibold transition-colors',
                mode === option.value
                  ? 'bg-white/14 text-foreground'
                  : 'text-muted-foreground hover:text-foreground'
              )}
            >
              <option.icon className="size-4" />
              {option.label}
            </button>
          ))}
        </div>
      )}

      {mode === 'qr' ? (
        <BunkerQRMode onStatusChange={setQrStatus} />
      ) : (
        <BunkerPasteMode onLoadingChange={setPasteLoading} />
      )}
    </div>
  )
}

// ─── Bunker QR Mode (nostrconnect://) ─────────────────────────────────────

function BunkerQRMode({
  onStatusChange
}: {
  onStatusChange?: (status: BunkerConnectionStatus) => void
}) {
  const { login } = useAuth()
  const isMobile = useIsMobile()
  const [uri, setUri] = useState<string | null>(null)
  const [status, setStatus] = useState<BunkerConnectionStatus>('generating')
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const abortRef = useRef<AbortController | null>(null)

  const startConnection = useCallback(async () => {
    // Abort any existing connection
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller

    setUri(null)
    setError(null)
    setStatus('generating')
    setCopied(false)
    trackEvent(AnalyticsEvent.LOGIN_STARTED, { method: 'bunker', flow: 'qr' })

    try {
      const signer = await createNostrConnectSigner({
        timeout: 60_000,
        signal: controller.signal,
        onURI: generatedUri => {
          setUri(generatedUri)
          setStatus('waiting')
        }
      })

      if (controller.signal.aborted) return

      setStatus('connecting')
      await login(signer, 'bunker')
    } catch (err) {
      if (controller.signal.aborted) return
      trackEvent(AnalyticsEvent.LOGIN_FAILED, { method: 'bunker', flow: 'qr' })
      const message = err instanceof Error ? err.message : 'Failed to connect'
      setError(
        message.includes('timed out') || message.includes('abort')
          ? 'Connection timed out. Make sure your signer app scanned the QR code.'
          : message
      )
      setStatus('error')
    }
  }, [login])

  useEffect(() => {
    const id = requestAnimationFrame(() => startConnection())
    return () => {
      cancelAnimationFrame(id)
      abortRef.current?.abort()
    }
  }, [startConnection])

  useEffect(() => {
    onStatusChange?.(status)
  }, [onStatusChange, status])

  async function handleCopy() {
    if (!uri) return
    await navigator.clipboard.writeText(uri)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  if (status === 'generating') {
    return (
      <div className="flex flex-col items-center gap-3 py-8">
        <Spinner size={24} className="text-tone-light" />
        <p className="text-sm text-muted-foreground">Generating connection…</p>
      </div>
    )
  }

  if (status === 'connecting') {
    return (
      <div className="flex flex-col items-center gap-3 py-8">
        <Spinner size={24} className="text-tone-light" />
        <p className="text-sm text-muted-foreground">
          Signer connected, signing in…
        </p>
      </div>
    )
  }

  if (status === 'error') {
    return (
      <div className="flex animate-fade flex-col items-center gap-4 py-6 text-center">
        <span className="flex size-12 items-center justify-center rounded-full bg-danger/15 text-danger">
          <AlertCircle className="size-5" />
        </span>
        <p role="alert" className="text-sm text-muted-foreground">
          {error}
        </p>
        <Button variant="secondary" onClick={startConnection}>
          <RefreshCw />
          Try again
        </Button>
      </div>
    )
  }

  // status === 'waiting'
  return (
    <div className="flex animate-fade flex-col items-center gap-4">
      <div className="rounded-2xl bg-white p-4">
        <QRCodeSVG value={uri!} size={200} />
      </div>

      <div className="flex items-center gap-2 text-[13px] text-muted-foreground">
        <Spinner size={12} className="text-tone-light" />
        Waiting for signer to connect…
      </div>

      <div className="flex w-full flex-col gap-2.5">
        {isMobile && (
          <Button asChild className="w-full">
            <a href={uri!}>
              <Smartphone />
              Log in with Amber
            </a>
          </Button>
        )}

        <Button variant="secondary" onClick={handleCopy} className="w-full">
          {copied ? <Check className="text-success" /> : <Copy />}
          {copied ? 'Copied' : 'Copy URI'}
        </Button>
      </div>

      <p className="text-center text-[13px] text-subtle">
        Scan with your signer app (
        <a
          href="https://nsec.app"
          target="_blank"
          rel="noopener noreferrer"
          className="text-tone-light underline-offset-4 hover:underline"
        >
          nsec.app
        </a>
        , Amber, etc.)
      </p>
    </div>
  )
}

// ─── Bunker Paste Mode (bunker://) ────────────────────────────────────────

function BunkerPasteMode({
  onLoadingChange
}: {
  onLoadingChange?: (loading: boolean) => void
}) {
  const { login } = useAuth()
  const [bunkerUrl, setBunkerUrl] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    setError(null)

    if (!bunkerUrl.startsWith('bunker://')) {
      setError('URL must start with bunker://')
      return
    }

    setLoading(true)
    onLoadingChange?.(true)
    trackEvent(AnalyticsEvent.LOGIN_STARTED, {
      method: 'bunker',
      flow: 'paste'
    })
    try {
      const signer = await createBunkerSigner(bunkerUrl, { timeout: 30_000 })
      await login(signer, 'bunker')
    } catch (err) {
      trackEvent(AnalyticsEvent.LOGIN_FAILED, {
        method: 'bunker',
        flow: 'paste'
      })
      const message =
        err instanceof Error ? err.message : 'Failed to connect to bunker'
      setError(message)
      toast.error(message)
    } finally {
      setLoading(false)
      onLoadingChange?.(false)
    }
  }

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-4">
      <div className="space-y-2">
        <Label htmlFor="bunker-input">Bunker URL</Label>
        <Input
          id="bunker-input"
          type="text"
          placeholder="bunker://..."
          value={bunkerUrl}
          onChange={e => {
            setBunkerUrl(e.target.value)
            setError(null)
          }}
          aria-invalid={error ? true : undefined}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          disabled={loading}
        />
        {error && <ErrorNote>{error}</ErrorNote>}
      </div>

      <p className="text-[13px] text-muted-foreground">
        Get a bunker URL from your{' '}
        <a
          href="https://nsec.app"
          target="_blank"
          rel="noopener noreferrer"
          className="text-tone-light underline-offset-4 hover:underline"
        >
          NsecBunker
        </a>{' '}
        provider.
      </p>

      <Button
        type="submit"
        disabled={!bunkerUrl.trim() || loading}
        className="w-full"
      >
        {loading ? (
          <>
            <Spinner size={16} className="text-current" />
            Connecting to bunker…
          </>
        ) : (
          <>
            <Plug />
            Connect
          </>
        )}
      </Button>
    </form>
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
