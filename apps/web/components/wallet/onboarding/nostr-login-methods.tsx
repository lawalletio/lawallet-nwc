'use client'

import { useRouter } from 'next/navigation'
import { NostrConnectForm } from '@/components/shared/nostr-connect-form'
import {
  AuthIntro,
  AuthScreen,
  riseDelay
} from '@/components/wallet/onboarding/auth-screen'
import { postAuthPath } from '@/lib/client/pending-activation'
import { useT } from '@/lib/client/i18n'

/**
 * The Nostr sign-in methods, split out of the login screen so `/wallet/login`
 * stays a two-option choice (passkey or Nostr). Everything key-shaped —
 * private key, bunker, browser extension — lives here.
 *
 * Back goes to `/wallet/login` explicitly rather than `router.back()` so a
 * deep link into this screen still lands somewhere useful.
 */
export function NostrLoginMethods() {
  const router = useRouter()
  const t = useT().onboarding.nostr

  return (
    <AuthScreen onBack={() => router.push('/wallet/login')}>
      <div className="flex flex-1 flex-col gap-8 pt-6">
        <AuthIntro title={t.title} lead={t.subtitle} />

        <div className="animate-rise" style={riseDelay(2)}>
          <NostrConnectForm
            submitLabel={t.submit}
            loadingLabel={t.loading}
            // The wallet keeps the key so a reload does not ask for it again.
            persistSecret
            onSuccess={() => router.replace(postAuthPath('/wallet'))}
          />
        </div>
      </div>
    </AuthScreen>
  )
}
