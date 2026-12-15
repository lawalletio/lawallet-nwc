'use client'

import React from 'react'
import { AtSign, CreditCard, Plus, Star, Wallet } from 'lucide-react'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { cn } from '@/lib/utils'
import { truncateHex } from '@/lib/client/format'
import { useSettings } from '@/lib/client/hooks/use-settings'
import type { WalletAddress } from '@/lib/client/hooks/use-wallet-addresses'
import type { CardData } from '@/lib/client/hooks/use-cards'
import {
  useRemoteWalletMutations,
  type RemoteWalletData
} from '@/lib/client/hooks/use-remote-wallets'
import { WalletLiveBalance } from '../wallet-live-balance'
import { routesThroughPrimaryWallet } from '../primary-wallet'

interface Props {
  wallets: RemoteWalletData[]
  addresses: WalletAddress[]
  cards: CardData[]
  onOpenDetail: (walletId: string) => void
}

/**
 * Wallets tab (mobile) — read-only. Each wallet card shows its identity
 * + live balance, then everything bound to it: Lightning Addresses
 * (CUSTOM_NWC pointing here, when this wallet is linked to
 * the primary address)
 * and Cards (explicit `remoteWalletId`). Rebinds happen from the
 * Addresses / Cards tabs, not here — tapping a wallet opens its detail
 * dialog (Send / Receive / manage).
 */
export function WalletTab({ wallets, addresses, cards, onOpenDetail }: Props) {
  if (wallets.length === 0) {
    return <EmptyWalletsState />
  }

  return (
    <ul className="stagger-in flex flex-col gap-2.5">
      {wallets.map(w => {
        // Same binding logic as WalletDetailBody / buildGraph.
        const boundLas = addresses.filter(a => {
          return routesThroughPrimaryWallet(a, w.id, addresses)
        })
        const boundCards = cards.filter(c => c.remoteWalletId === w.id)
        const isLive = w.status !== 'REVOKED'

        return (
          <li key={w.id}>
            <button
              type="button"
              onClick={() => onOpenDetail(w.id)}
              className="lw-card flex w-full flex-col gap-4 rounded-2xl p-4 text-left transition-transform active:scale-[0.985] active:duration-80"
            >
              {/* Identity + balance */}
              <div className="flex w-full items-center gap-3">
                <span
                  className={cn(
                    'grid size-[38px] shrink-0 place-items-center rounded-full bg-white/8',
                    w.status === 'DISABLED' && 'text-subtle',
                    w.status === 'REVOKED' && 'bg-danger/14 text-danger'
                  )}
                >
                  <Wallet className="size-4" />
                </span>
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="flex items-center gap-1 text-[15px] font-semibold leading-tight">
                    <span className="truncate">{w.name}</span>
                    {w.isDefault && (
                      <Star
                        className="size-3 shrink-0 fill-tone-light text-tone-light"
                        aria-label="Primary"
                      />
                    )}
                  </span>
                  <span className="lw-label mt-1.5 truncate text-[10px] text-subtle">
                    {w.type} · {w.status.toLowerCase()}
                  </span>
                </span>
                <WalletLiveBalance walletId={isLive ? w.id : null} size="sm" />
              </div>

              {/* Bound entities */}
              {boundLas.length === 0 && boundCards.length === 0 ? (
                <p className="border-t pt-3 text-[13px] text-subtle lw-hairline">
                  Nothing bound yet.
                </p>
              ) : (
                <div className="flex flex-wrap gap-1.5 border-t pt-3 lw-hairline">
                  {boundLas.map(a => (
                    <Badge
                      key={`la:${a.username}`}
                      variant="secondary"
                      className="max-w-full font-medium"
                    >
                      <AtSign className="size-3 shrink-0 text-lw-lightning-light" />
                      <span className="truncate">{a.username}</span>
                    </Badge>
                  ))}
                  {boundCards.map(c => (
                    <Badge
                      key={`card:${c.id}`}
                      variant="secondary"
                      className="max-w-full font-medium"
                    >
                      <CreditCard className="size-3 shrink-0" />
                      <span className="truncate">
                        {c.title ??
                          c.lightningAddress?.username ??
                          truncateHex(c.id)}
                      </span>
                    </Badge>
                  ))}
                </div>
              )}
            </button>
          </li>
        )
      })}
    </ul>
  )
}

/**
 * Empty state for the Wallets tab. When the operator has enabled LNCurl, it
 * doubles as a one-tap CTA to mint a free disposable wallet — mirroring the
 * desktop ghost wallet node.
 */
function EmptyWalletsState() {
  const { data: settings } = useSettings()
  const lncurlEnabled = settings?.lncurl_enabled === 'true'
  const { createLncurlWallet, loading } = useRemoteWalletMutations()

  async function handleCreate() {
    try {
      await createLncurlWallet()
      toast.success('LNCurl wallet created')
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : 'Could not create LNCurl wallet'
      )
    }
  }

  if (!lncurlEnabled) {
    return (
      <div className="flex flex-col items-center gap-3 px-1 py-12 text-center">
        <span className="grid size-11 place-items-center rounded-full bg-white/8 text-muted-foreground">
          <Wallet className="size-5" />
        </span>
        <p className="text-sm text-muted-foreground">No remote wallets yet.</p>
      </div>
    )
  }

  return (
    <div className="flex flex-col items-center gap-4 rounded-2xl border border-dashed border-input bg-white/3 px-5 py-9 text-center">
      <span className="grid size-11 place-items-center rounded-full bg-white/8 text-muted-foreground">
        <Wallet className="size-5" />
      </span>
      <p className="max-w-xs text-sm leading-relaxed text-muted-foreground">
        No wallet yet. Spin up a free disposable LNCurl wallet to start
        receiving.
      </p>
      <Button onClick={handleCreate} disabled={loading}>
        {loading ? <Spinner className="size-4" /> : <Plus className="size-4" />}
        Create LNCurl wallet
      </Button>
    </div>
  )
}
