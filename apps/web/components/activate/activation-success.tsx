'use client'

import { useRouter } from 'next/navigation'
import { Button } from '@/components/ui/button'
import { Card3D } from '@/components/activate/card-3d'
import { Confetti, SuccessBadge } from '@/components/shared/success-burst'
import { useT } from '@/lib/client/i18n'

/**
 * Celebration screen shown after a successful claim: confetti rain, an
 * expanding success ring + drawn checkmark, the activated card, and a CTA into
 * the wallet. Pure CSS animation — pieces are seeded deterministically per
 * index so there's no hydration mismatch.
 */
export function ActivationSuccess({
  imageUrl,
  title,
  nextPath = '/wallet',
  claimAddress = false,
  bonusSats = null
}: {
  imageUrl?: string | null
  title?: string
  nextPath?: string
  claimAddress?: boolean
  /** Sats the claim route actually paid. Omitted when the bonus is off. */
  bonusSats?: number | null
}) {
  const router = useRouter()
  const t = useT().activate

  return (
    <div className="relative flex flex-1 flex-col items-center justify-center overflow-hidden text-center">
      <Confetti />
      <SuccessBadge />

      <h1 className="animate-fade-in text-2xl font-semibold text-foreground">
        {t.success.title}
      </h1>
      {(!claimAddress || (bonusSats != null && bonusSats > 0)) && (
        <p className="animate-fade-in mt-2 max-w-xs text-sm text-muted-foreground">
          {!claimAddress &&
            (title ? (
              <>
                <span className="font-medium text-foreground">{title}</span>
                {t.success.linkedNamed}
              </>
            ) : (
              t.success.linked
            ))}
          {bonusSats != null && bonusSats > 0 && (
            <span className="mt-2 block font-medium text-foreground">
              {t.success.bonus(bonusSats.toLocaleString('en-US'))}
            </span>
          )}
        </p>
      )}

      <div className="my-8 scale-90">
        <Card3D imageUrl={imageUrl} title={title} glow={false} />
      </div>

      <Button
        className="h-12 w-full max-w-xs"
        onClick={() => router.push(nextPath)}
      >
        {claimAddress ? t.success.claimAddress : t.openWallet}
      </Button>
    </div>
  )
}
