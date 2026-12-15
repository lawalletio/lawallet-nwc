'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { Cloud, Fingerprint, KeyRound } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import {
  AuthIntro,
  AuthScreen,
  ErrorLine,
  riseDelay
} from '@/components/wallet/onboarding/auth-screen'
import { useAuth } from '@/components/admin/auth-context'
import { useSettings } from '@/lib/client/hooks/use-settings'
import { createNsecSigner } from '@/lib/client/nostr-signer'
import { postAuthPath } from '@/lib/client/pending-activation'
import {
  registerPasskeyAccount,
  translatePasskeyError
} from '@/lib/client/passkey-api'
import { useT } from '@/lib/client/i18n'
import { errorText } from '@/lib/client/i18n/errors'

/**
 * Create-account flow for passkey users. The account's Nostr key is DERIVED
 * from the passkey via the WebAuthn PRF extension — deterministic, client-
 * side, never held by the server — so there is no forced backup step: the
 * passkey itself regenerates the key on any device it syncs to. The whole
 * WebAuthn ceremony runs inside the button's click handler (Safari/iOS
 * transient-activation requirement).
 */
export function PasskeyCreateFlow() {
  const router = useRouter()
  const { login } = useAuth()
  const { data: settings } = useSettings()
  const tAll = useT()
  const t = tAll.onboarding.passkey
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const community = settings?.community_name?.trim() || null

  async function handleCreate() {
    setError(null)
    setBusy(true)
    try {
      const identity = await registerPasskeyAccount()
      await login(createNsecSigner(identity.secretHex), 'passkey', {
        secret: identity.secretHex
      })
      router.replace(postAuthPath('/wallet/welcome'))
    } catch (err) {
      const passkeyError = translatePasskeyError(err)
      if (passkeyError.kind === 'cancelled') {
        setError(t.cancelled)
      } else {
        const message = errorText(tAll, passkeyError, passkeyError.message)
        setError(message)
        toast.error(message)
      }
      setBusy(false)
    }
  }

  return (
    <AuthScreen
      onBack={() => router.push('/wallet/signup')}
      actions={
        <Button
          type="button"
          size="lg"
          className="w-full"
          onClick={handleCreate}
          disabled={busy}
        >
          {busy ? <Spinner size={16} /> : <Fingerprint />}
          {busy ? t.waiting : t.submit}
        </Button>
      }
    >
      <div className="flex flex-col gap-8 pt-6">
        <AuthIntro title={t.title} lead={t.subtitle(community)} />

        <ul
          className="lw-card animate-rise flex flex-col divide-y divide-white/8 rounded-3xl"
          style={riseDelay(2)}
        >
          <Benefit icon={<Fingerprint />}>{t.benefitBiometric}</Benefit>
          <Benefit icon={<Cloud />}>{t.benefitSync}</Benefit>
          <Benefit icon={<KeyRound />}>{t.benefitKey}</Benefit>
        </ul>

        {error && <ErrorLine>{error}</ErrorLine>}
      </div>
    </AuthScreen>
  )
}

function Benefit({
  icon,
  children
}: {
  icon: React.ReactNode
  children: React.ReactNode
}) {
  return (
    <li className="flex items-start gap-3 p-4">
      <span
        aria-hidden
        className="flex size-10 shrink-0 items-center justify-center rounded-full bg-white/8 text-tone-light [&_svg]:size-5"
      >
        {icon}
      </span>
      <span className="pt-0.5 text-[15px] leading-snug text-muted-foreground">
        {children}
      </span>
    </li>
  )
}
