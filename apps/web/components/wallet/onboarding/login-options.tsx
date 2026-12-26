'use client'

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { KeyRound } from 'lucide-react'
import { PasskeyLoginButton } from '@/components/shared/passkey-login-button'
import { EmailLoginForm } from '@/components/shared/email-login-form'
import { useSettings } from '@/lib/client/hooks/use-settings'
import { Button } from '@/components/ui/button'
import {
  AuthIntro,
  AuthScreen,
  riseDelay
} from '@/components/wallet/onboarding/auth-screen'
import { postAuthPath } from '@/lib/client/pending-activation'
import { useT } from '@/lib/client/i18n'
import type { PasskeyImportSource } from '@/lib/passkey-import-sources'

export function LoginOptions({
  importSources = []
}: {
  /** Offers the import from another app's passkey when non-empty. */
  importSources?: PasskeyImportSource[]
}) {
  const router = useRouter()
  const t = useT().onboarding.login
  const { data: settings } = useSettings()
  const emailEnabled = settings?.email_login_enabled === 'true'

  return (
    <AuthScreen
      actions={
        <div className="flex flex-col items-center gap-1 text-center">
          <p className="text-sm text-muted-foreground">{t.newHere}</p>
          <Button asChild variant="ghost" className="w-full text-tone-light">
            <Link href="/wallet/signup">{t.createAccount}</Link>
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-8 pt-6">
        <AuthIntro title={t.title} lead={t.subtitle} />

        <div
          className="animate-rise flex w-full flex-col gap-5"
          style={riseDelay(2)}
        >
          {/* Email first when enabled: one form for new and returning users. */}
          {emailEnabled && (
            <>
              <EmailLoginForm context="wallet" />
              <Or label={t.or} />
            </>
          )}
          {/* Passkey-first: renders nothing on unsupported browsers, leaving
              the Nostr button as the only option. It is the screen's main
              action unless the email form above already is. */}
          <PasskeyLoginButton
            mode="authenticate"
            variant={emailEnabled ? 'secondary' : 'default'}
            className={emailEnabled ? 'w-full' : 'h-14 w-full px-7 text-lg'}
            label={t.passkey}
            showCrossDeviceHint
            surfaceCancel
            importSources={importSources}
            onSuccess={() => router.replace(postAuthPath('/wallet'))}
          />

          <Or label={t.or} />

          {/* The key-based methods (private key, bunker, extension) get their
              own screen so this one stays a simple two-option choice. */}
          <Button
            asChild
            variant="secondary"
            size={emailEnabled ? 'default' : 'lg'}
            className="w-full"
          >
            <Link href="/wallet/login/nostr">
              <KeyRound />
              {t.continueWithNostr}
            </Link>
          </Button>
        </div>
      </div>
    </AuthScreen>
  )
}

/** A hairline with a word in its gap, so nothing has to mask the backdrop. */
function Or({ label }: { label: string }) {
  return (
    <div className="flex items-center gap-3 text-[13px] text-subtle">
      <span aria-hidden className="h-px flex-1 bg-white/8" />
      {label}
      <span aria-hidden className="h-px flex-1 bg-white/8" />
    </div>
  )
}
