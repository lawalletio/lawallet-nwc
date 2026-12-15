'use client'

import { useEffect, useRef, useState } from 'react'
import { BrandLogotype } from '@/components/ui/brand-logotype'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { Button } from '@/components/ui/button'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { useAuth } from '@/components/admin/auth-context'
import { useNostrProfile } from '@/lib/client/nostr-profile'
import { Skeleton } from '@/components/ui/skeleton'
import { CONTAINER } from '@/components/landing/section'
import { cn } from '@/lib/utils'

// 34px to the eye, 44px to the finger.
const TAP = 'relative before:absolute before:inset-x-0 before:-inset-y-[5px]'

interface LandingNavbarProps {
  setupNeeded: boolean
  onLoginClick: () => void
}

export function LandingNavbar({
  setupNeeded,
  onLoginClick
}: LandingNavbarProps) {
  const router = useRouter()
  const { status, pubkey } = useAuth()
  const { profile } = useNostrProfile(pubkey)

  const isAuthenticated = status === 'authenticated'
  const displayName = profile?.displayName || profile?.name || null
  const avatarFallback = (
    profile?.name?.[0] ||
    profile?.displayName?.[0] ||
    pubkey?.slice(0, 2) ||
    '?'
  ).toUpperCase()

  // The bar turns to glass once the page leaves the top: a sentinel above
  // the sticky nav, so no scroll listener runs.
  const topRef = useRef<HTMLDivElement>(null)
  const [scrolled, setScrolled] = useState(false)
  useEffect(() => {
    const node = topRef.current
    if (!node || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(([entry]) =>
      setScrolled(!entry?.isIntersecting)
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  return (
    <>
      <div ref={topRef} aria-hidden className="-mb-px h-px" />
      <nav className="sticky top-0 z-40 w-full">
        {/* Transparent over the hero; a hairline glass bar once scrolled. */}
        <div
          aria-hidden
          className={cn(
            'absolute inset-0 -z-10 border-b bg-background/70 backdrop-blur-xl transition-opacity duration-200 lw-hairline',
            scrolled ? 'opacity-100' : 'opacity-0'
          )}
        />
        <div
          className={cn(CONTAINER, 'flex h-16 items-center justify-between')}
        >
          <BrandLogotype
            width={110}
            height={26}
            className="h-6 w-auto min-w-0 sm:h-[26px]"
            priority
          />

          <div className="flex items-center gap-2">
            {status === 'loading' ? (
              <Skeleton className="size-[34px] rounded-full" />
            ) : isAuthenticated ? (
              <>
                <div className="hidden items-center gap-2 pr-2 sm:flex">
                  <Avatar className="size-[34px]">
                    {profile?.picture && (
                      <AvatarImage
                        src={profile.picture}
                        alt={displayName ?? 'User'}
                      />
                    )}
                    <AvatarFallback className="text-xs">
                      {avatarFallback}
                    </AvatarFallback>
                  </Avatar>
                  {displayName && (
                    <span className="max-w-[160px] truncate text-sm font-medium text-foreground">
                      {displayName}
                    </span>
                  )}
                </div>
                <Button variant="ghost" size="sm" className={TAP} asChild>
                  <Link href="/wallet">Wallet</Link>
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  className={TAP}
                  onClick={() => router.push('/admin')}
                >
                  Dashboard
                </Button>
              </>
            ) : (
              <>
                <Button variant="ghost" size="sm" className={TAP} asChild>
                  <Link href="/wallet">Try wallet</Link>
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  className={TAP}
                  onClick={onLoginClick}
                >
                  {setupNeeded ? 'Set up' : 'Log in'}
                </Button>
              </>
            )}
          </div>
        </div>
      </nav>
    </>
  )
}
