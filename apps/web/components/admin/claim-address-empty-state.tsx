'use client'

import { ArrowRight, AtSign } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useSettings } from '@/lib/client/hooks/use-settings'

/**
 * Dashboard empty state for an account without a lightning address: a panel
 * in the page tone that previews the address they're about to claim, plus the
 * one primary action.
 */
export function ClaimAddressEmptyState({ onClaim }: { onClaim: () => void }) {
  const { data: settings } = useSettings()
  const domain = settings?.domain?.trim() || 'lawallet.io'

  return (
    <div className="lw-tint mx-auto my-6 flex w-full max-w-md flex-col items-center gap-6 rounded-3xl px-6 py-10 text-center sm:my-12 sm:py-12">
      <span className="lw-fill grid size-16 animate-pop place-items-center rounded-full">
        <AtSign className="size-7" strokeWidth={2.5} />
      </span>

      <div className="stagger-in flex w-full flex-col items-center gap-6">
        {/* The address-to-be, as it will read. */}
        <div className="lw-glass inline-flex h-14 max-w-full items-center rounded-pill px-5 font-mono text-lg sm:text-xl">
          <span className="text-muted-foreground">you</span>
          <span
            aria-hidden
            className="mx-px h-6 w-0.5 animate-pulse rounded-pill bg-tone-light"
          />
          <span className="truncate text-tone-light">@{domain}</span>
        </div>

        <h2 className="text-[28px] font-extrabold leading-[1.05] tracking-[-0.03em]">
          Claim your Lightning address.
        </h2>

        <Button size="lg" className="group w-full max-w-xs" onClick={onClaim}>
          Claim now
          <ArrowRight className="transition-transform group-hover:translate-x-0.5" />
        </Button>
      </div>
    </div>
  )
}
