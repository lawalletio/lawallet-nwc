'use client'

import { Button } from '@/components/ui/button'
import { CONTAINER, Reveal } from '@/components/landing/section'
import { cn } from '@/lib/utils'

interface CtaSectionProps {
  onClaim: () => void
  onSetup: () => void
  setupNeeded: boolean
}

/** The page's one action again, at the end. */
export function CtaSection({ onClaim, onSetup, setupNeeded }: CtaSectionProps) {
  return (
    <section className="border-t lw-hairline">
      <div className={cn(CONTAINER, 'pb-6 pt-16 md:pt-24 lg:pt-32')}>
        <Reveal className="lw-card flex flex-col gap-8 rounded-3xl p-7 md:flex-row md:items-center md:justify-between md:p-12">
          <div className="max-w-xl">
            <h2 className="lw-headline text-balance">
              {setupNeeded ? 'Finish setting up.' : 'Pick a name. Get paid.'}
            </h2>
            <p className="mt-4 text-lg leading-normal text-muted-foreground">
              {setupNeeded
                ? 'This instance is not set up yet. Sign in to take the root role and finish setup.'
                : 'Claim your Lightning address and receive from any wallet.'}
            </p>
          </div>
          <Button
            size="lg"
            className="shrink-0"
            onClick={setupNeeded ? onSetup : onClaim}
          >
            {setupNeeded ? 'Set up' : 'Claim your address'}
          </Button>
        </Reveal>
      </div>
    </section>
  )
}
