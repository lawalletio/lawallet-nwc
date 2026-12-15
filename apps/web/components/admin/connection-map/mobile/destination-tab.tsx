'use client'

import { MapPin, Wallet, Waypoints } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import type { RemoteWalletData } from '@/lib/client/hooks/use-remote-wallets'
import type { ProxyDestinationRoute } from '../proxy-destinations'

export function DestinationTab({
  destinations,
  wallets,
  domain
}: {
  destinations: ProxyDestinationRoute[]
  wallets: RemoteWalletData[]
  domain: string
}) {
  const walletNames = new Map(wallets.map(wallet => [wallet.id, wallet.name]))

  return (
    <div className="stagger-in flex flex-col gap-2.5">
      <div className="flex items-center gap-2 px-1 pb-1 text-[13px] text-muted-foreground">
        <Waypoints className="size-4 shrink-0" aria-hidden />
        Active destinations used by address and wallet proxies.
      </div>
      {destinations.map(destination => (
        <div key={destination.address} className="lw-card rounded-2xl p-4">
          <div className="flex items-center gap-3">
            <span className="grid size-[38px] shrink-0 place-items-center rounded-full bg-white/8">
              <MapPin className="size-4" aria-hidden />
            </span>
            <span className="min-w-0 truncate font-mono text-sm font-medium">
              {destination.address}
            </span>
          </div>
          <div className="mt-4 flex flex-wrap gap-1.5">
            {destination.lightningAddressUsernames.map(username => (
              <Badge
                key={`address:${username}`}
                variant="secondary"
                className="font-medium"
              >
                {username}@{domain}
              </Badge>
            ))}
            {destination.walletIds.map(walletId => (
              <Badge
                key={`wallet:${walletId}`}
                variant="secondary"
                className="font-medium"
              >
                <Wallet className="size-3" aria-hidden />
                {walletNames.get(walletId) ?? 'Remote wallet'}
              </Badge>
            ))}
          </div>
        </div>
      ))}
    </div>
  )
}
