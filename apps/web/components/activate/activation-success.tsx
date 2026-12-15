'use client'

import { useRouter } from 'next/navigation'
import { Button } from '@/components/ui/button'
import { Card3D } from '@/components/activate/card-3d'
import { Confetti, SuccessBadge } from '@/components/shared/success-burst'
import { useT } from '@/lib/client/i18n'

/**
 * Celebration screen shown after a successful claim: confetti rain, a success
 * mark that pops and draws its check, the activated card, and a CTA into the
 * wallet. A card going live is a payment-like moment, so it earns the long
 * animation; everything plays once. Pure CSS — pieces are seeded
 * deterministically per index so there's no hydration mismatch.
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
    <div className="relative flex flex-1 flex-col items-center justify-center overflow-hidden pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-10 text-center">
      <Confetti />
      <SuccessBadge />

      <h1 className="lw-headline animate-rise text-balance [animation-delay:80ms]">
        {t.success.title}
      </h1>
      {(!claimAddress || (bonusSats != null && bonusSats > 0)) && (
        <p className="animate-rise mt-3 max-w-xs text-pretty text-base text-muted-foreground [animation-delay:160ms]">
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
            <span className="mt-2 block font-semibold tabular-nums text-foreground">
              {t.success.bonus(bonusSats.toLocaleString('en-US'))}
            </span>
          )}
        </p>
      )}

      <div className="my-8 scale-90">
        <Card3D imageUrl={imageUrl} title={title} float={false} />
      </div>

      <Button
        size="lg"
        className="animate-rise w-full max-w-xs [animation-delay:240ms]"
        onClick={() => router.push(nextPath)}
      >
        {claimAddress ? t.success.claimAddress : t.openWallet}
      </Button>
    </div>
  )
}
