'use client'

import Link from 'next/link'
import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { Fingerprint, KeyRound } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  AuthIntro,
  AuthScreen
} from '@/components/wallet/onboarding/auth-screen'
import { isPasskeySupported } from '@/lib/client/passkey-api'
import { useT } from '@/lib/client/i18n'

/**
 * Sign-up chooser sitting between `landing` and the concrete account
 * creation flows. Passkey-first for mainstream users (hidden when the
 * browser lacks WebAuthn); Nostr users can still generate a random key, or
 * bail out to `/wallet/login` if they already have one.
 *
 * Back goes to `/wallet/landing` explicitly — `router.back()` can leave the
 * wallet (to `/` or `/admin`) depending on how the user got here.
 */
export function SignupChoice() {
  const router = useRouter()
  const [passkeySupported] = useState(() => isPasskeySupported())
  const t = useT().onboarding.signup

  return (
    <AuthScreen
      onBack={() => router.push('/wallet/landing')}
      actionsDelay={2}
      actions={
        <>
          {passkeySupported && (
            <Button asChild size="lg" className="w-full">
              <Link href="/wallet/create-passkey">
                <Fingerprint />
                {t.passkey}
              </Link>
            </Button>
          )}
          <Button
            asChild
            variant={passkeySupported ? 'secondary' : 'default'}
            size="lg"
            className="w-full"
          >
            <Link href="/wallet/create-account">
              <KeyRound />
              {t.randomKey}
            </Link>
          </Button>
          <Button asChild variant="ghost" className="w-full">
            <Link href="/wallet/login">{t.haveKey}</Link>
          </Button>
        </>
      }
    >
      <AuthIntro
        className="pt-6"
        title={t.title}
        lead={passkeySupported ? t.subtitlePasskey : t.subtitleNostr}
      />
    </AuthScreen>
  )
}
