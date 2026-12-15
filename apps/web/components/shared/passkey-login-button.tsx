'use client'

import { useState } from 'react'
import { Fingerprint } from 'lucide-react'
import { toast } from 'sonner'
import { Button, type ButtonProps } from '@/components/ui/button'
import { FieldError } from '@/components/ui/field'
import { Spinner } from '@/components/ui/spinner'
import { useAuth } from '@/components/admin/auth-context'
import { createNsecSigner } from '@/lib/client/nostr-signer'
import {
  authenticateWithPasskey,
  isPasskeySupported,
  registerPasskeyAccount,
  translatePasskeyError
} from '@/lib/client/passkey-api'
import { useT } from '@/lib/client/i18n'
import { errorText } from '@/lib/client/i18n/errors'

interface PasskeyLoginButtonProps {
  /**
   * `authenticate` signs in with an existing passkey (username-less);
   * `register` creates a brand-new account whose Nostr key is derived from
   * the passkey via the WebAuthn PRF extension — the same key on every
   * device the passkey syncs to.
   */
  mode: 'authenticate' | 'register'
  onSuccess?: () => void
  label?: string
  variant?: ButtonProps['variant']
  /** `lg` where this is the screen's main action. */
  size?: ButtonProps['size']
  className?: string
  /** Renders the cross-device hint copy under the button. */
  showCrossDeviceHint?: boolean
  disabled?: boolean
  /**
   * Show the "prompt was closed" line (inline, never a toast) so a cancelled
   * ceremony has an obvious retry. On Android `NotAllowedError` also means
   * "no passkey on this device", a provider failure or no screen lock, so
   * login surfaces opt in too — staying silent there reads as a dead button.
   */
  surfaceCancel?: boolean
  /**
   * Replaces the default duplicate-credential copy. Card activation uses this
   * to point at the "I already have a passkey" button on the same screen.
   */
  duplicateMessage?: string
}

/**
 * The single passkey entry point every login surface reuses (admin modal,
 * wallet login, onboarding, card activation). Renders nothing when the
 * browser lacks WebAuthn, so unsupported devices see the existing UI
 * unchanged.
 *
 * The whole ceremony (begin fetch → browser prompt → verify → session
 * commit) runs inside the click handler — Safari/iOS require WebAuthn calls
 * within transient user activation, so never move this into an effect.
 */
export function PasskeyLoginButton({
  mode,
  onSuccess,
  label,
  variant = 'default',
  size,
  className,
  showCrossDeviceHint = false,
  disabled = false,
  surfaceCancel = false,
  duplicateMessage
}: PasskeyLoginButtonProps) {
  const t = useT()
  const { login } = useAuth()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Support is browser-dependent but stable for the page's lifetime.
  const [supported] = useState(() => isPasskeySupported())

  if (!supported) return null

  const buttonLabel =
    label ??
    (mode === 'register'
      ? t.auth.createWithPasskey
      : t.auth.continueWithPasskey)

  async function handleClick() {
    setError(null)
    setBusy(true)
    try {
      const identity =
        mode === 'register'
          ? await registerPasskeyAccount()
          : await authenticateWithPasskey()
      // The derived key IS the login: ordinary NIP-98 exchange, secret
      // persisted like the nsec method so reloads restore silently.
      await login(createNsecSigner(identity.secretHex), 'passkey', {
        secret: identity.secretHex
      })
      onSuccess?.()
    } catch (err) {
      const passkeyError = translatePasskeyError(err)
      const { kind } = passkeyError
      const localized = errorText(t, passkeyError, passkeyError.message)
      if (kind === 'cancelled') {
        if (surfaceCancel) setError(localized)
        return
      }
      const message =
        kind === 'duplicate' && duplicateMessage ? duplicateMessage : localized
      setError(message)
      toast.error(message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-2">
      <Button
        type="button"
        variant={variant}
        size={size}
        className={className}
        onClick={handleClick}
        disabled={busy || disabled}
      >
        {busy ? <Spinner size={16} /> : <Fingerprint />}
        {busy ? t.auth.waitingForDevice : buttonLabel}
      </Button>
      {error && <FieldError>{error}</FieldError>}
      {showCrossDeviceHint && (
        <p className="text-[13px] leading-snug text-muted-foreground">
          {t.auth.crossDeviceHint}
        </p>
      )}
    </div>
  )
}
