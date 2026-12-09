'use client'

import { useState } from 'react'
import Image from 'next/image'
import Link from 'next/link'
import { AtSign } from 'lucide-react'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { VerifiedBadge } from '@/components/shared/verified-badge'
import { useVerifiedNip05 } from '@/lib/client/nip05-claim-status'
import { Spinner } from '@/components/ui/spinner'
import { useAuth } from '@/components/admin/auth-context'
import { useNostrProfile } from '@/lib/client/nostr-profile'
import { useBrandLogotypes } from '@/lib/client/hooks/use-brand'
import { cn } from '@/lib/utils'

// Press feedback: a springy zoom-out on tap that bounces back on release.
const PRESS_CLASSES =
  'transition-transform duration-200 ease-[cubic-bezier(0.34,1.56,0.64,1)] active:scale-90 motion-reduce:transition-none motion-reduce:active:scale-100'

/** Centered loading veil shown over a circle while its page is navigating in. */
function NavigatingVeil() {
  return (
    <span className="absolute inset-0 z-10 flex items-center justify-center rounded-full bg-background/60 backdrop-blur-xs animate-in fade-in-0 duration-150">
      <Spinner size={24} />
    </span>
  )
}

interface IdentityCirclesProps {
  className?: string
  /**
   * Per-circle diameter. Defaults to 64/80 (mobile/desktop). The avatar
   * fallback text size scales with this via the base Avatar component.
   */
  size?: 'sm' | 'md' | 'lg'
}

const SIZE_CLASSES: Record<Required<IdentityCirclesProps>['size'], string> = {
  sm: 'size-12 sm:size-14',
  md: 'size-16 sm:size-20',
  lg: 'size-20 sm:size-24'
}

// The @ circle reads as a connector between the two identity discs, so
// it's visually de-emphasized — about 60% of the outer circles' diameter.
const CONNECTOR_SIZE_CLASSES: Record<
  Required<IdentityCirclesProps>['size'],
  string
> = {
  sm: 'size-8 sm:size-9',
  md: 'size-10 sm:size-12',
  lg: 'size-12 sm:size-14'
}

/**
 * Three-circle identity badge: the signed-in user's avatar, an @ symbol,
 * and the community's isotypo. Visualizes "you@community" as a glance so
 * the admin home doesn't lead with a generic header — who you are and
 * which deployment you're on is the first thing you see.
 *
 * All three circles are the same diameter; the @ sits in the middle as a
 * peer rather than a small separator so the trio reads as a visual
 * equation. Community isotypo falls back to the static LaWallet mark when
 * the operator hasn't uploaded their own (see useBrandLogotypes).
 */
export function IdentityCircles({
  className,
  size = 'md'
}: IdentityCirclesProps) {
  const { pubkey } = useAuth()
  const { profile } = useNostrProfile(pubkey)
  const verifiedNip05 = useVerifiedNip05()
  const { isotypo } = useBrandLogotypes()
  // Which circle is navigating, so we can veil it with a spinner until the
  // next page renders (which unmounts this component and clears the state).
  const [navigatingTo, setNavigatingTo] = useState<
    'profile' | 'community' | null
  >(null)

  const displayName =
    profile?.displayName || profile?.name || (pubkey ? pubkey.slice(0, 8) : '')
  const avatarFallback = (
    profile?.name?.[0] ||
    profile?.displayName?.[0] ||
    pubkey?.slice(0, 2) ||
    '?'
  )
    .slice(0, 2)
    .toUpperCase()

  const sizeClass = SIZE_CLASSES[size]
  const connectorSizeClass = CONNECTOR_SIZE_CLASSES[size]

  const avatar = (
    <Avatar
      className={cn(
        sizeClass,
        'ring-2 ring-border',
        pubkey &&
          'transition-transform hover:scale-105 hover:ring-ring focus-visible:outline-hidden focus-visible:ring-ring'
      )}
    >
      {profile?.picture && (
        <AvatarImage src={profile.picture} alt={displayName} />
      )}
      <AvatarFallback>{avatarFallback}</AvatarFallback>
    </Avatar>
  )

  return (
    <div
      className={cn(
        'flex items-center justify-center gap-4 sm:gap-5',
        className
      )}
    >
      {pubkey ? (
        <Link
          href={`/admin/users/${pubkey}`}
          aria-label="View my profile"
          onClick={() => setNavigatingTo('profile')}
          className={cn(
            'relative rounded-full focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background',
            PRESS_CLASSES
          )}
        >
          {avatar}
          {verifiedNip05 && (
            <span className="pointer-events-none absolute -bottom-0.5 -right-0.5 grid place-items-center rounded-full bg-background p-0.5">
              <VerifiedBadge
                label={`Verified as ${verifiedNip05}`}
                className={size === 'lg' ? 'size-7' : 'size-5'}
              />
            </span>
          )}
          {navigatingTo === 'profile' && <NavigatingVeil />}
        </Link>
      ) : (
        avatar
      )}

      <div
        className={cn(
          connectorSizeClass,
          'flex shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground ring-2 ring-border'
        )}
        aria-hidden
      >
        <AtSign className="size-1/2" />
      </div>

      <Link
        href="/admin/community"
        aria-label="About this community"
        onClick={() => setNavigatingTo('community')}
        className={cn(
          sizeClass,
          'relative flex shrink-0 items-center justify-center overflow-hidden rounded-full bg-card ring-2 ring-border',
          'hover:scale-105 hover:ring-ring focus-visible:outline-hidden focus-visible:ring-ring',
          PRESS_CLASSES
        )}
      >
        <Image
          src={isotypo}
          alt="Community isotypo"
          fill
          sizes="96px"
          className="object-contain p-2"
        />
        {navigatingTo === 'community' && <NavigatingVeil />}
      </Link>
    </div>
  )
}
