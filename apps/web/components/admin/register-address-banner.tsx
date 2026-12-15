'use client'

import React, { useState } from 'react'
import { useRouter } from 'next/navigation'
import { ArrowRight, AtSign, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useAuth } from '@/components/admin/auth-context'

interface RegisterAddressBannerProps {
  lightningAddress: string | null
}

// Closable nudge for admins who haven't claimed a Lightning Address yet.
// Renders nothing once dismissed, or for non-admins, or once an address
// exists. The dismissal is intentionally session-only — if the admin
// reloads, the prompt comes back until they claim something.
export function RegisterAddressBanner({
  lightningAddress
}: RegisterAddressBannerProps) {
  const router = useRouter()
  const { role } = useAuth()
  const [dismissed, setDismissed] = useState(false)

  if (dismissed || role !== 'ADMIN' || lightningAddress) return null

  return (
    <div className="lw-tint relative flex animate-drop items-start gap-4 rounded-3xl p-5 sm:p-6">
      {/* Icon */}
      <div className="flex size-11 shrink-0 items-center justify-center rounded-lg bg-primary/20 text-tone-light">
        <AtSign className="size-5" />
      </div>

      {/* Content */}
      <div className="min-w-0 flex-1 space-y-4">
        <div className="space-y-1 pr-10">
          <h3 className="text-lg font-bold leading-tight tracking-tight text-foreground">
            Claim your first Lightning address
          </h3>
          <p className="text-sm text-muted-foreground">
            You haven&apos;t set up a Lightning address yet. Pick a username so
            you can start receiving payments and identifying yourself on Nostr.
          </p>
        </div>

        <Button
          variant="secondary"
          size="sm"
          onClick={() => router.push('/admin/addresses/register')}
        >
          Register now
          <ArrowRight />
        </Button>
      </div>

      {/* Close button */}
      <button
        onClick={() => setDismissed(true)}
        aria-label="Dismiss"
        className="absolute right-2 top-2 flex size-11 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-white/8 hover:text-foreground"
      >
        <X className="size-4" />
      </button>
    </div>
  )
}
