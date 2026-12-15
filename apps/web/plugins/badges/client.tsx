'use client'

import { useEffect, useState } from 'react'
import { AlertCircle, Award } from 'lucide-react'
import { useAuth } from '@/components/admin/auth-context'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Card, CardContent } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { truncateNpub } from '@/lib/client/format'
import type { LawalletPluginClient } from '../_runtime/client-registry'

interface AwardRow {
  pubkey: string
  badge: string
  reason?: string
  awardedAt: string
}

function BadgesPage() {
  const { apiClient } = useAuth()
  const [awards, setAwards] = useState<AwardRow[] | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    apiClient
      .get<{ awards: AwardRow[] }>('/api/plugins/badges/awards')
      .then(res => setAwards(res.awards))
      .catch(err => setError(err instanceof Error ? err.message : 'Failed'))
  }, [apiClient])

  return (
    <div className="flex flex-col gap-6 px-4 py-6 sm:px-6">
      <header className="flex flex-col gap-2">
        <p className="lw-label lw-label-slashes">Plugin</p>
        <div className="flex items-center gap-3">
          <Award aria-hidden className="size-6 text-tone-light" />
          <h1 className="text-[28px] font-extrabold leading-tight tracking-[-0.03em]">
            Badges
          </h1>
        </div>
        <p className="max-w-prose text-[15px] leading-relaxed text-muted-foreground">
          Granted to members on paid invoices, or through the API.
        </p>
      </header>

      {error && (
        <Alert variant="destructive" className="max-w-3xl">
          <AlertCircle aria-hidden />
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {!awards && !error && <Skeleton className="h-32 max-w-3xl rounded-3xl" />}
      {awards && awards.length === 0 && (
        <div className="flex max-w-3xl flex-col items-center gap-4 rounded-3xl border border-dashed border-white/20 px-6 py-16 text-center">
          <span className="grid size-12 place-items-center rounded-full bg-primary/16 text-tone-light">
            <Award aria-hidden className="size-5" />
          </span>
          <p className="max-w-md text-sm leading-relaxed text-muted-foreground">
            No badges awarded yet. Badges are granted automatically on paid
            invoices, or via POST /api/plugins/badges/awards.
          </p>
        </div>
      )}

      <div className="stagger-in grid gap-3 sm:grid-cols-2 sm:gap-4 lg:grid-cols-3">
        {awards?.map(a => (
          <Card key={`${a.pubkey}:${a.badge}`}>
            <CardContent className="flex h-full flex-col gap-4 p-6">
              <span className="grid size-11 place-items-center rounded-lg bg-primary/16 text-tone-light">
                <Award aria-hidden className="size-5" />
              </span>
              <div className="flex flex-1 flex-col gap-1.5">
                <h2 className="text-lg font-semibold leading-snug tracking-tight">
                  {a.badge}
                </h2>
                {a.reason && (
                  <p className="text-sm leading-relaxed text-muted-foreground">
                    {a.reason}
                  </p>
                )}
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/7 pt-4">
                <span className="font-mono text-xs text-muted-foreground">
                  {truncateNpub(a.pubkey)}
                </span>
                <span className="text-xs tabular-nums text-subtle">
                  {new Date(a.awardedAt).toLocaleString()}
                </span>
              </div>
            </CardContent>
          </Card>
        ))}
      </div>
    </div>
  )
}

export const badgesPluginClient: LawalletPluginClient = {
  id: 'badges',
  navItems: [
    {
      title: 'Badges',
      href: '/admin/plugins/badges',
      icon: Award,
      group: 'platform'
    }
  ],
  Page: BadgesPage
}
