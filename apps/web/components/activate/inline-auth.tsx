'use client'

import { useMemo, useState } from 'react'
import Link from 'next/link'
import { ArrowLeft, KeyRound } from 'lucide-react'
import { toast } from 'sonner'
import { generateSecretKey } from 'nostr-tools/pure'
import { nip19 } from 'nostr-tools'
import { bytesToHex } from 'nostr-tools/utils'
import { Button } from '@/components/ui/button'
import { FieldError } from '@/components/ui/field'
import { Spinner } from '@/components/ui/spinner'
import { useAuth } from '@/components/admin/auth-context'
import { PasskeyLoginButton } from '@/components/shared/passkey-login-button'
import { SecretKeyReveal } from '@/components/shared/secret-key-reveal'
import { isPasskeySupported } from '@/lib/client/passkey-api'
import { createNsecSigner } from '@/lib/client/nostr-signer'
import { useT } from '@/lib/client/i18n'

type Mode = 'choose' | 'create'

/**
 * Compact connect/register panel rendered inline on the activate page so the
 * user never leaves the flow. `login()` (from the shared auth context) only
 * sets session state — it does not redirect — so when it resolves the parent's
 * status flips to `authenticated` and the claim auto-fires. `onAuthStart` lets
 * the parent arm that auto-activation.
 */
export function InlineAuth({
  onAuthStart,
  intent = 'activate',
  onHaveAccount
}: {
  onAuthStart: () => void
  /** `recover` / `withdraw` swap the copy; the flow is the same. */
  intent?: 'activate' | 'recover' | 'withdraw'
  /** Sign in without leaving the page (e.g. open the login modal) instead of linking to /wallet/login. */
  onHaveAccount?: () => void
}) {
  const { login } = useAuth()
  const all = useT()
  const dict = all.activate
  const t =
    intent === 'recover'
      ? {
          ...dict.inlineAuth,
          intro: dict.recover.intro,
          introNoPasskey: dict.recover.introNoPasskey,
          activating: dict.recover.working,
          createAndActivate: dict.recover.createAndRecover
        }
      : intent === 'withdraw'
        ? {
            ...dict.inlineAuth,
            intro: all.withdrawLink.wallet.intro,
            introNoPasskey: all.withdrawLink.wallet.introNoPasskey,
            activating: all.withdrawLink.wallet.working,
            createAndActivate: all.withdrawLink.wallet.create,
            newKeyBody: all.withdrawLink.wallet.newKeyBody
          }
        : dict.inlineAuth
  const [mode, setMode] = useState<Mode>('choose')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [passkeySupported] = useState(() => isPasskeySupported())

  // Freshly-generated key for the create flow
  const { nsec, hex } = useMemo(() => {
    const secretKey = generateSecretKey()
    return { nsec: nip19.nsecEncode(secretKey), hex: bytesToHex(secretKey) }
  }, [])
  const [confirmed, setConfirmed] = useState(false)

  async function runLogin(make: () => Promise<void> | void) {
    setError(null)
    setLoading(true)
    onAuthStart()
    try {
      await make()
      // success → parent effect claims; keep the spinner up through the flip.
    } catch (err) {
      const message = err instanceof Error ? err.message : t.connectFailed
      setError(message)
      toast.error(message)
      setLoading(false)
    }
  }

  if (mode === 'choose') {
    return (
      <div className="w-full space-y-3">
        <p className="text-pretty pb-1 text-center text-[15px] leading-snug text-muted-foreground">
          {passkeySupported ? t.intro : t.introNoPasskey}
        </p>
        {/* The passkey is the screen's one primary action. Where the browser
            cannot make one it renders nothing and the Nostr key takes over. */}
        <PasskeyLoginButton
          mode="register"
          size="lg"
          className="w-full"
          label={t.passkey}
          surfaceCancel
          duplicateMessage={t.duplicate}
          onSuccess={onAuthStart}
        />
        <Button
          variant={passkeySupported ? 'secondary' : 'default'}
          size={passkeySupported ? 'default' : 'lg'}
          className="w-full"
          onClick={() => setMode('create')}
        >
          <KeyRound />
          {t.nostr}
        </Button>
        {onHaveAccount ? (
          <Button variant="ghost" className="w-full" onClick={onHaveAccount}>
            {t.haveAccount}
          </Button>
        ) : (
          // The card is remembered (pending-activation), so login returns here.
          <Button asChild variant="ghost" className="w-full">
            <Link href="/wallet/login">{t.haveAccount}</Link>
          </Button>
        )}
      </div>
    )
  }

  return (
    // `data-mode` lets the page make room for this taller panel.
    <div data-mode="create" className="animate-fade w-full space-y-4">
      <BackButton onClick={() => setMode('choose')} disabled={loading} />
      <div className="space-y-1.5">
        <h2 className="text-xl font-bold tracking-tight text-foreground">
          {t.newKeyTitle}
        </h2>
        <p className="text-pretty text-sm leading-snug text-muted-foreground">
          {t.newKeyBody}
        </p>
      </div>

      <SecretKeyReveal
        nsec={nsec}
        disabled={loading}
        confirmed={confirmed}
        onConfirmedChange={setConfirmed}
        confirmLabel={t.confirmLabel}
      />

      {error && <FieldError>{error}</FieldError>}

      <Button
        size="lg"
        className="w-full"
        disabled={!confirmed || loading}
        onClick={() =>
          runLogin(() => login(createNsecSigner(hex), 'nsec', { secret: nsec }))
        }
      >
        {loading ? <Spinner size={16} /> : null}
        {loading ? t.activating : t.createAndActivate}
      </Button>
    </div>
  )
}

function BackButton({
  onClick,
  disabled
}: {
  onClick: () => void
  disabled?: boolean
}) {
  const t = useT()
  return (
    // 34px to the eye, 44px to the finger.
    <Button
      type="button"
      variant="ghost"
      size="sm"
      onClick={onClick}
      disabled={disabled}
      className="relative -ml-3 text-muted-foreground after:absolute after:-inset-y-[5px] after:inset-x-0 hover:text-foreground"
    >
      <ArrowLeft />
      {t.common.back}
    </Button>
  )
}
