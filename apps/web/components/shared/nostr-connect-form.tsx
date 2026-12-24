'use client'

import React, { useState, useEffect, useId, useRef, useCallback } from 'react'
import {
  Check,
  CircleAlert,
  Eye,
  EyeOff,
  Puzzle,
  QrCode,
  Copy,
  Link,
  RefreshCw,
  Smartphone
} from 'lucide-react'
import { QRCodeSVG } from '@/components/ui/qr-code'
import { toast } from 'sonner'
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs'
import { Button } from '@/components/ui/button'
import { FieldError } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Spinner } from '@/components/ui/spinner'
import { useIsMobile } from '@/components/ui/use-mobile'
import { cn } from '@/lib/utils'
import {
  useAuth,
  type LoginMethod,
  type SignerCredentials
} from '@/components/admin/auth-context'
import type { NostrSigner } from '@nostrify/nostrify'
import {
  createNsecSigner,
  createBrowserSigner,
  createBunkerSigner,
  createNostrConnectSigner,
  hasBrowserExtension
} from '@/lib/client/nostr-signer'
import { useT, type Dict } from '@/lib/client/i18n'
import { isBunkerRelayUrl } from '@/lib/nostr'
import { copyText } from '@/components/ui/copy-text'
import { withTimeout } from '@/lib/wallet/payment-outcome'

/**
 * Callback signature for consumers that want to reuse the NIP-07/nsec/bunker
 * inputs without triggering a full NIP-98 → JWT exchange. The default handler
 * (when `handleSigner` is omitted) calls `useAuth().login`. The third argument
 * is only passed when the caller sets `persistSecret`.
 */
export type NostrSignerHandler = (
  signer: NostrSigner,
  method: LoginMethod,
  credentials?: SignerCredentials
) => Promise<void>

interface NostrConnectFormProps {
  /** Called after successful login/unlock */
  onSuccess?: () => void
  /** Button labels */
  submitLabel?: string
  loadingLabel?: string
  /**
   * Optional override for what to do with the signer once obtained. Defaults
   * to `useAuth().login(signer, method)` — the full NIP-98 → JWT exchange.
   * The signer-unlock flow passes a handler that only sets the signer in
   * memory, keeping the existing JWT session intact.
   */
  handleSigner?: NostrSignerHandler
  /**
   * Hand the typed key or bunker URL to the handler along with the signer, so
   * it is stored and a reload can rebuild the signer without asking again.
   * Off unless a caller asks for it: a caller that forgets gets no storage.
   */
  persistSecret?: boolean
  /**
   * Reports every sign-in attempt and every failure, including a bunker that
   * never connects (no signer, so `handleSigner` is never reached).
   */
  onAttempt?: NostrAttemptReporter
  /**
   * Whether to render the "Or continue with extension" section. Defaults to
   * `true` in login flows; unlock callers hide it because an extension
   * signer would already have been rehydrated automatically.
   */
  showExtension?: boolean
  /**
   * Told while a bunker connection is being finalised, so a host dialog can
   * hold its own navigation until the sign-in settles.
   */
  onBusyChange?: (busy: boolean) => void
  /**
   * On mobile, also offer the `nostrconnect://` URI as a link, for a signer
   * app (Amber) installed on the same device.
   */
  signerAppLink?: boolean
}

export type NostrAttemptReporter = (
  outcome: 'started' | 'failed',
  method: LoginMethod,
  flow?: 'qr' | 'paste'
) => void

function useDefaultLoginHandler(): NostrSignerHandler {
  const { login } = useAuth()
  return login
}

export function NostrConnectForm({
  onSuccess,
  submitLabel,
  loadingLabel,
  handleSigner,
  persistSecret = false,
  onAttempt,
  showExtension = true,
  onBusyChange,
  signerAppLink
}: NostrConnectFormProps) {
  const t = useT()
  submitLabel ??= t.auth.login
  loadingLabel ??= t.auth.signingIn
  const [extensionAvailable] = useState(() => hasBrowserExtension())
  const defaultHandler = useDefaultLoginHandler()
  const onSigner = handleSigner ?? defaultHandler

  // While a bunker sign-in settles, every way to start another one or to
  // unmount this one (the tabs, the QR/paste switch, the extension) is gone.
  const [busy, setBusy] = useState(false)
  const reportBusy = useCallback(
    (next: boolean) => {
      setBusy(next)
      onBusyChange?.(next)
    },
    [onBusyChange]
  )

  // One primary action per screen: the extension when it is offered (one
  // tap, nothing to type), else the form's own submit.
  const extensionOffered = showExtension && extensionAvailable

  return (
    <div className="w-full space-y-6">
      {/* Tabs: Private key / Bunker */}
      <Tabs defaultValue="nsec" className="w-full">
        {!busy && (
          <TabsList className="flex w-full">
            <TabsTrigger value="nsec" className="flex-1">
              {t.auth.privateKeyTab}
            </TabsTrigger>
            <TabsTrigger value="bunker" className="flex-1">
              Bunker
            </TabsTrigger>
          </TabsList>
        )}

        <TabsContent value="nsec">
          <NsecForm
            onSuccess={onSuccess}
            submitLabel={submitLabel}
            loadingLabel={loadingLabel}
            onSigner={onSigner}
            persistSecret={persistSecret}
            onAttempt={onAttempt}
            primary={!extensionOffered}
          />
        </TabsContent>
        <TabsContent value="bunker">
          <BunkerForm
            onSuccess={onSuccess}
            submitLabel={submitLabel}
            loadingLabel={loadingLabel}
            onSigner={onSigner}
            persistSecret={persistSecret}
            onAttempt={onAttempt}
            primary={!extensionOffered}
            busy={busy}
            onBusyChange={reportBusy}
            signerAppLink={signerAppLink}
          />
        </TabsContent>
      </Tabs>

      {extensionOffered && !busy && (
        <>
          {/* Hairlines either side of the label: no patch of background, so
              it sits on a page, a card or a dialog alike. */}
          <div className="flex items-center gap-3">
            <span aria-hidden className="h-px flex-1 bg-white/8" />
            <span className="lw-label text-[11px] text-subtle">
              {t.auth.orContinueWith}
            </span>
            <span aria-hidden className="h-px flex-1 bg-white/8" />
          </div>

          <ExtensionButton
            onSuccess={onSuccess}
            onSigner={onSigner}
            onAttempt={onAttempt}
          />
        </>
      )}
    </div>
  )
}

/**
 * How long a connected remote signer gets to answer the sign-in request. The
 * prompt is on another device and easy to miss; without a deadline the form
 * would stay held with nothing to press.
 */
const BUNKER_SIGN_TIMEOUT_MS = 60_000

/** The eye inside a secret field: 40px, clear of the text. */
const FIELD_TOGGLE =
  'absolute right-1.5 top-1/2 grid size-10 -translate-y-1/2 place-items-center rounded-full text-subtle transition-colors hover:bg-white/8 hover:text-foreground'

// ─── Private Key Form ──────────────────────────────────────────────────────

function NsecForm({
  onSuccess,
  submitLabel,
  loadingLabel,
  onSigner,
  persistSecret,
  onAttempt,
  primary
}: {
  onSuccess?: () => void
  submitLabel: string
  loadingLabel: string
  onSigner: NostrSignerHandler
  persistSecret: boolean
  onAttempt?: NostrAttemptReporter
  /** This submit is the screen's primary action. */
  primary: boolean
}) {
  const t = useT()
  const inputId = useId()
  const [nsec, setNsec] = useState('')
  const [showKey, setShowKey] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    setError(null)
    setLoading(true)
    onAttempt?.('started', 'nsec')

    try {
      const key = nsec.trim()
      const signer = createNsecSigner(key)
      await onSigner(
        signer,
        'nsec',
        persistSecret ? { secret: key } : undefined
      )
      onSuccess?.()
    } catch (err) {
      onAttempt?.('failed', 'nsec')
      const message = err instanceof Error ? err.message : t.auth.loginFailed
      setError(message)
      toast.error(message)
    } finally {
      setLoading(false)
    }
  }

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-5 pt-1">
      <div className="space-y-2">
        <Label htmlFor={inputId} className="sr-only">
          {t.auth.nsecLabel}
        </Label>
        <div className="relative">
          <Input
            id={inputId}
            type={showKey ? 'text' : 'password'}
            placeholder={t.auth.nsecPlaceholder}
            value={nsec}
            onChange={e => {
              setNsec(e.target.value)
              setError(null)
            }}
            aria-invalid={error ? true : undefined}
            className="pr-12"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
          />
          <button
            type="button"
            onClick={() => setShowKey(!showKey)}
            aria-label={t.auth.toggleKeyVisibility}
            aria-pressed={showKey}
            className={FIELD_TOGGLE}
            tabIndex={-1}
          >
            {showKey ? (
              <EyeOff className="size-4" />
            ) : (
              <Eye className="size-4" />
            )}
          </button>
        </div>
        {error && <FieldError role="alert">{error}</FieldError>}
      </div>

      <Button
        type="submit"
        variant={primary ? 'default' : 'secondary'}
        size={primary ? 'lg' : 'default'}
        disabled={!nsec.trim() || loading}
        className="w-full"
      >
        {loading ? (
          <>
            <Spinner size={16} />
            {loadingLabel}
          </>
        ) : (
          submitLabel
        )}
      </Button>
    </form>
  )
}

// ─── Bunker Form ───────────────────────────────────────────────────────────

/** `url` is already trimmed. */
function isValidBunkerUrl(url: string, t: Dict): string | null {
  if (!url.startsWith('bunker://')) {
    return t.auth.bunkerMustStart
  }
  try {
    const withoutScheme = url.slice('bunker://'.length)
    const [pubkeyPart] = withoutScheme.split('?')
    if (!pubkeyPart || !/^[0-9a-f]{64}$/i.test(pubkeyPart)) {
      return t.auth.bunkerBadPubkey
    }
    const params = new URLSearchParams(withoutScheme.split('?')[1] || '')
    if (!params.get('relay')) {
      return t.auth.bunkerNoRelay
    }
    if (!params.getAll('relay').every(isBunkerRelayUrl)) {
      return t.auth.bunkerBadRelay
    }
  } catch {
    return t.auth.bunkerBadFormat
  }
  return null
}

function useReportBusy(busy: boolean, onBusyChange: (busy: boolean) => void) {
  useEffect(() => {
    onBusyChange(busy)
    return () => onBusyChange(false)
  }, [busy, onBusyChange])
}

function BunkerForm({
  onSuccess,
  submitLabel,
  loadingLabel,
  onSigner,
  persistSecret,
  onAttempt,
  primary,
  busy,
  onBusyChange,
  signerAppLink
}: {
  onSuccess?: () => void
  submitLabel: string
  loadingLabel: string
  onSigner: NostrSignerHandler
  persistSecret: boolean
  onAttempt?: NostrAttemptReporter
  primary: boolean
  busy: boolean
  onBusyChange: (busy: boolean) => void
  signerAppLink?: boolean
}) {
  const t = useT()
  const [mode, setMode] = useState<'qr' | 'paste'>('qr')
  const segment = (active: boolean) =>
    cn(
      'relative inline-flex h-9 flex-1 items-center justify-center gap-1.5 rounded-pill text-[13.5px] font-semibold transition-colors [&_svg]:size-3.5',
      active ? 'text-foreground' : 'text-muted-foreground hover:text-foreground'
    )

  return (
    <div className="flex flex-col gap-5 pt-1">
      {/* The kit's segmented pill: the active segment is a glass thumb that
          slides (transform only) under the two labels. */}
      {!busy && (
        <div className="relative flex rounded-pill bg-white/6 p-1 inset-ring inset-ring-white/10">
          <span
            aria-hidden
            className={cn(
              'lw-glass absolute inset-y-1 left-1 w-[calc(50%-4px)] rounded-pill transition-transform duration-300 ease-pop',
              mode === 'paste' && 'translate-x-full'
            )}
          />
          <button
            type="button"
            onClick={() => setMode('qr')}
            aria-pressed={mode === 'qr'}
            className={segment(mode === 'qr')}
          >
            <QrCode />
            {t.auth.showQr}
          </button>
          <button
            type="button"
            onClick={() => setMode('paste')}
            aria-pressed={mode === 'paste'}
            className={segment(mode === 'paste')}
          >
            <Link />
            {t.auth.pasteUrl}
          </button>
        </div>
      )}

      {mode === 'qr' ? (
        <BunkerQRMode
          onSuccess={onSuccess}
          onSigner={onSigner}
          onAttempt={onAttempt}
          onBusyChange={onBusyChange}
          signerAppLink={signerAppLink}
        />
      ) : (
        <BunkerPasteMode
          onBusyChange={onBusyChange}
          onSuccess={onSuccess}
          submitLabel={submitLabel}
          loadingLabel={loadingLabel}
          onSigner={onSigner}
          persistSecret={persistSecret}
          onAttempt={onAttempt}
          primary={primary}
        />
      )}
    </div>
  )
}

// ─── Bunker QR Mode (nostrconnect://) ─────────────────────────────────────

function BunkerQRMode({
  onSuccess,
  onSigner,
  onAttempt,
  onBusyChange,
  signerAppLink
}: {
  onSuccess?: () => void
  onSigner: NostrSignerHandler
  onAttempt?: NostrAttemptReporter
  onBusyChange: (busy: boolean) => void
  signerAppLink?: boolean
}) {
  const t = useT()
  const isMobile = useIsMobile()
  const [uri, setUri] = useState<string | null>(null)
  const [status, setStatus] = useState<
    'generating' | 'waiting' | 'connecting' | 'error'
  >('generating')
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const abortRef = useRef<AbortController | null>(null)

  const startConnection = useCallback(async () => {
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller

    setUri(null)
    setError(null)
    setStatus('generating')
    setCopied(false)
    onAttempt?.('started', 'bunker', 'qr')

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
      await withTimeout(
        onSigner(signer, 'bunker'),
        BUNKER_SIGN_TIMEOUT_MS,
        t.auth.signerNoAnswer
      )
      onSuccess?.()
    } catch (err) {
      if (controller.signal.aborted) return
      onAttempt?.('failed', 'bunker', 'qr')
      const message = err instanceof Error ? err.message : t.auth.connectFailed
      setError(
        message.includes('timed out') || message.includes('abort')
          ? t.auth.connectTimedOut
          : message
      )
      setStatus('error')
    }
  }, [onSigner, onSuccess, onAttempt, t])

  useEffect(() => {
    const id = requestAnimationFrame(() => startConnection())
    return () => {
      cancelAnimationFrame(id)
      abortRef.current?.abort()
    }
  }, [startConnection])

  useReportBusy(status === 'connecting', onBusyChange)

  async function handleCopy() {
    if (!uri) return
    if (!(await copyText(uri))) {
      toast.error(t.shared.qr.copyFailed)
      return
    }
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  if (status === 'generating') {
    return (
      <div
        role="status"
        className="flex flex-col items-center gap-3 py-8 text-tone-light"
      >
        <Spinner size={24} />
        <p className="text-sm text-muted-foreground">
          {t.auth.generatingConnection}
        </p>
      </div>
    )
  }

  if (status === 'connecting') {
    return (
      <div
        role="status"
        className="flex flex-col items-center gap-3 py-8 text-tone-light"
      >
        <Spinner size={24} />
        <p className="text-sm text-muted-foreground">
          {t.auth.signerConnected}
        </p>
      </div>
    )
  }

  if (status === 'error') {
    return (
      <div className="flex flex-col items-center gap-4 py-8">
        <p
          role="alert"
          className="flex items-start gap-1.5 text-center text-sm leading-snug text-danger"
        >
          <CircleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" />
          <span>{error}</span>
        </p>
        <Button variant="outline" size="sm" onClick={startConnection}>
          <RefreshCw />
          {t.auth.tryAgain}
        </Button>
      </div>
    )
  }

  return (
    <div className="flex flex-col items-center gap-3">
      {/* A QR is always dark modules on a white tile, with a quiet zone. */}
      <div className="animate-pop rounded-3xl bg-white p-4">
        <QRCodeSVG value={uri!} size={200} />
      </div>

      {signerAppLink && isMobile && (
        <Button asChild className="w-full">
          <a href={uri!}>
            <Smartphone />
            {t.auth.loginWithAmber}
          </a>
        </Button>
      )}
      <Button variant="ghost" size="sm" onClick={handleCopy}>
        {copied ? <Check className="animate-pop text-success" /> : <Copy />}
        {copied ? t.common.copied : t.auth.copyUri}
      </Button>

      <div
        role="status"
        className="flex items-center gap-2 text-[13px] text-muted-foreground"
      >
        <Spinner size={12} className="text-tone-light" />
        {t.auth.waitingForSigner}
      </div>

      <p className="text-pretty text-center text-[13px] leading-snug text-subtle">
        {t.auth.scanWithSignerPrefix}
        <a
          href="https://nsec.app"
          target="_blank"
          rel="noopener noreferrer"
          className="text-tone-light underline-offset-4 hover:underline"
        >
          nsec.app
        </a>
        {t.auth.scanWithSignerSuffix}
      </p>
    </div>
  )
}

// ─── Bunker Paste Mode (bunker://) ────────────────────────────────────────

function BunkerPasteMode({
  onSuccess,
  submitLabel,
  loadingLabel,
  onSigner,
  persistSecret,
  onAttempt,
  primary,
  onBusyChange
}: {
  onSuccess?: () => void
  submitLabel: string
  loadingLabel: string
  onSigner: NostrSignerHandler
  persistSecret: boolean
  onAttempt?: NostrAttemptReporter
  primary: boolean
  onBusyChange: (busy: boolean) => void
}) {
  const t = useT()
  const inputId = useId()
  const [bunkerUrl, setBunkerUrl] = useState('')
  const [showUrl, setShowUrl] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useReportBusy(loading, onBusyChange)

  // Leaving the form (a closed dialog, another tab) ends a connection that is
  // still being made: nothing is signed in, stored or linked afterwards.
  const abortRef = useRef<AbortController | null>(null)
  useEffect(() => () => abortRef.current?.abort(), [])

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    setError(null)

    const url = bunkerUrl.trim()
    const validationError = isValidBunkerUrl(url, t)
    if (validationError) {
      setError(validationError)
      return
    }

    const controller = new AbortController()
    abortRef.current = controller
    setLoading(true)
    onAttempt?.('started', 'bunker', 'paste')
    try {
      const signer = await createBunkerSigner(url, {
        timeout: 30_000,
        signal: controller.signal
      })
      if (controller.signal.aborted) return
      await withTimeout(
        onSigner(signer, 'bunker', persistSecret ? { secret: url } : undefined),
        BUNKER_SIGN_TIMEOUT_MS,
        t.auth.signerNoAnswer
      )
      onSuccess?.()
    } catch (err) {
      if (controller.signal.aborted) return
      onAttempt?.('failed', 'bunker', 'paste')
      const message =
        err instanceof Error ? err.message : t.auth.bunkerConnectFailed
      setError(message)
      toast.error(message)
    } finally {
      setLoading(false)
    }
  }

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-5">
      <div className="space-y-2">
        <Label htmlFor={inputId} className="sr-only">
          {t.auth.bunkerUrlLabel}
        </Label>
        <div className="relative">
          <Input
            id={inputId}
            type={showUrl ? 'text' : 'password'}
            placeholder="bunker://..."
            value={bunkerUrl}
            onChange={e => {
              setBunkerUrl(e.target.value)
              setError(null)
            }}
            aria-invalid={error ? true : undefined}
            className="pr-12"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            disabled={loading}
          />
          <button
            type="button"
            onClick={() => setShowUrl(!showUrl)}
            aria-label={t.auth.toggleUrlVisibility}
            aria-pressed={showUrl}
            className={FIELD_TOGGLE}
            tabIndex={-1}
          >
            {showUrl ? (
              <EyeOff className="size-4" />
            ) : (
              <Eye className="size-4" />
            )}
          </button>
        </div>
        {error && <FieldError role="alert">{error}</FieldError>}
      </div>

      <Button
        type="submit"
        variant={primary ? 'default' : 'secondary'}
        size={primary ? 'lg' : 'default'}
        disabled={!bunkerUrl.trim() || loading}
        className="w-full"
      >
        {loading ? (
          <>
            <Spinner size={16} />
            {loadingLabel}
          </>
        ) : (
          submitLabel
        )}
      </Button>
    </form>
  )
}

// ─── Extension Button ──────────────────────────────────────────────────────

function ExtensionButton({
  onSuccess,
  onSigner,
  onAttempt
}: {
  onSuccess?: () => void
  onSigner: NostrSignerHandler
  onAttempt?: NostrAttemptReporter
}) {
  const t = useT()
  const [loading, setLoading] = useState(false)

  async function handleConnect() {
    setLoading(true)
    onAttempt?.('started', 'extension')
    try {
      const signer = createBrowserSigner()
      await onSigner(signer, 'extension')
      onSuccess?.()
    } catch (error) {
      onAttempt?.('failed', 'extension')
      toast.error(
        error instanceof Error ? error.message : t.auth.extensionConnectFailed
      )
    } finally {
      setLoading(false)
    }
  }

  return (
    <Button
      size="lg"
      onClick={handleConnect}
      disabled={loading}
      className="w-full"
    >
      {loading ? (
        <>
          <Spinner size={16} />
          {t.auth.connecting}
        </>
      ) : (
        <>
          <Puzzle />
          {t.auth.withExtension}
        </>
      )}
    </Button>
  )
}
