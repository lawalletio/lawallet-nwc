'use client'

import Link from 'next/link'
import { ArrowRight, AtSign, KeyRound, Zap } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  AUTH_BACKDROP,
  AuthIntro,
  AuthScreen,
  riseDelay
} from '@/components/wallet/onboarding/auth-screen'
import { useT } from '@/lib/client/i18n'
import { cn } from '@/lib/utils'

export function CommunityNoteCard() {
  const t = useT().onboarding.welcome
  return (
    // This route sits outside the `(auth)` layout, so it brings the wallet's
    // light and its phone-width column itself.
    <div className={cn(AUTH_BACKDROP, 'flex min-h-dvh flex-1 flex-col')}>
      <div className="mx-auto flex w-full max-w-md flex-1 flex-col px-6">
        <AuthScreen
          actions={
            <Button asChild size="lg" className="w-full">
              <Link href="/wallet">
                {t.enter}
                <ArrowRight />
              </Link>
            </Button>
          }
        >
          <div className="flex flex-col gap-8 pt-6">
            <AuthIntro title={t.title} lead={t.body} />

            <div
              className="animate-rise flex flex-col gap-3"
              style={riseDelay(2)}
            >
              <p className="lw-label px-2">{t.thingsToKnow}</p>
              <ul className="lw-card flex flex-col divide-y divide-white/8 rounded-3xl">
                <Tip icon={<KeyRound />}>{t.tipKey}</Tip>
                <Tip icon={<AtSign />}>{t.tipAddress}</Tip>
                <Tip icon={<Zap />}>{t.tipSats}</Tip>
              </ul>
            </div>
          </div>
        </AuthScreen>
      </div>
    </div>
  )
}

function Tip({
  icon,
  children
}: {
  icon: React.ReactNode
  children: React.ReactNode
}) {
  return (
    <li className="flex items-center gap-3 p-4">
      <span
        aria-hidden
        className="flex size-10 shrink-0 items-center justify-center rounded-full bg-white/8 text-tone-light [&_svg]:size-5"
      >
        {icon}
      </span>
      <span className="text-[15px] leading-snug text-foreground">
        {children}
      </span>
    </li>
  )
}
