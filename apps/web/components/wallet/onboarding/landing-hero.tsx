'use client'

import Link from 'next/link'
import { Button } from '@/components/ui/button'
import {
  AuthIntro,
  AuthScreen
} from '@/components/wallet/onboarding/auth-screen'
import { useSettings } from '@/lib/client/hooks/use-settings'
import { useT } from '@/lib/client/i18n'

/**
 * Unauthenticated landing for `/wallet`: the community's logo, the brand's
 * line as a centred hero, and two stacked actions (Create account / Log in).
 */
export function LandingHero() {
  const t = useT().onboarding.landing
  const { data: settings } = useSettings()
  const communityName = settings?.community_name?.trim() || 'LaWallet'

  return (
    <AuthScreen
      className="relative isolate"
      actions={
        <>
          <Button asChild size="lg" className="w-full">
            <Link href="/wallet/signup">{t.createAccount}</Link>
          </Button>
          <Button asChild variant="secondary" size="lg" className="w-full">
            <Link href="/wallet/login">{t.login}</Link>
          </Button>
        </>
      }
    >
      {/* The hero's watermark: a giant @ in the page tone, fading out. */}
      <span
        aria-hidden
        className="animate-fade pointer-events-none absolute left-1/2 top-[14%] -z-10 -translate-x-1/2 -rotate-10 select-none text-[26rem] font-extrabold leading-none text-primary/12 [mask-image:linear-gradient(160deg,black_15%,transparent_75%)]"
      >
        @
      </span>

      <AuthIntro
        centered
        display
        className="flex-1 justify-center"
        eyebrow={communityName}
        title={t.headline}
        lead={t.tagline}
      />
    </AuthScreen>
  )
}
