'use client'

import React, { useState } from 'react'
import { CreditCard } from 'lucide-react'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge'
import { truncateHex } from '@/lib/client/format'
import { useMyCardMutations, type CardData } from '@/lib/client/hooks/use-cards'
import type { RemoteWalletData } from '@/lib/client/hooks/use-remote-wallets'
import { BindingChip, type BindingTone } from './binding-chip'
import { WalletPickerDrawer, type PickerRow } from './wallet-picker-drawer'

interface Props {
  cards: CardData[]
  /** Null until they are read: without them nothing can be bound or unbound. */
  wallets: RemoteWalletData[] | null
  onOpenDetail: (cardId: string) => void
}

function chipFor(
  card: CardData,
  wallets: RemoteWalletData[] | null
): { label: string; tone: BindingTone } {
  if (card.remoteWalletId) {
    const w = wallets?.find(w => w.id === card.remoteWalletId)
    return { label: w?.name ?? 'Unknown wallet', tone: 'bound' }
  }
  // Unbound cards spend through the owner's primary-address wallet at run-time.
  return { label: 'Primary wallet', tone: 'default' }
}

/**
 * Cards tab (mobile). One row per Card: design thumb + name + paired
 * badge + tappable bound-wallet chip. The chip opens a bottom-sheet
 * picker that rebinds via the owner-scoped `PATCH /api/wallet/cards/:id`
 * (a specific wallet, or "use primary wallet" which clears
 * `remoteWalletId`). Row body → detail dialog.
 *
 * Cards come from the per-caller `/api/wallet/cards`, so the list is always
 * the cards paired to the logged-in account (an admin sees only their own).
 */
export function CardTab({ cards, wallets, onOpenDetail }: Props) {
  const { setCardWallet, updating } = useMyCardMutations()
  const [picker, setPicker] = useState<CardData | null>(null)

  async function rebind(card: CardData, walletId: string | null) {
    try {
      await setCardWallet(card.id, walletId)
      toast.success('Card updated')
      setPicker(null)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not update card')
    }
  }

  const pickerRows: PickerRow[] =
    picker && wallets
      ? [
          ...wallets.map(w => ({
            key: w.id,
            label: w.name,
            sublabel: w.isDefault ? 'Primary wallet' : w.type,
            active: picker.remoteWalletId === w.id,
            tone: 'wallet' as const,
            onSelect: () => rebind(picker, w.id)
          })),
          {
            key: '__default__',
            label: 'Use primary wallet',
            sublabel: 'Spend through your primary address wallet',
            active: picker.remoteWalletId === null,
            tone: 'default' as const,
            onSelect: () => rebind(picker, null)
          }
        ]
      : []

  if (cards.length === 0) {
    return (
      <div className="flex flex-col items-center gap-3 px-1 py-12 text-center">
        <span className="grid size-11 place-items-center rounded-full bg-white/8 text-muted-foreground">
          <CreditCard className="size-5" />
        </span>
        <p className="text-sm text-muted-foreground">No cards yet.</p>
      </div>
    )
  }

  return (
    <>
      <ul className="stagger-in flex flex-col gap-2.5">
        {cards.map(card => {
          const chip = chipFor(card, wallets)
          const title =
            card.title ??
            card.lightningAddress?.username ??
            truncateHex(card.id)
          return (
            <li key={card.id}>
              <div className="lw-card flex w-full items-center rounded-2xl">
                <button
                  type="button"
                  aria-label={`Open ${title} details`}
                  onClick={() => onOpenDetail(card.id)}
                  className="flex min-h-16 min-w-0 flex-1 items-center gap-3 rounded-l-2xl py-3 pl-4 pr-3 text-left transition-colors hover:bg-white/5 focus-visible:-outline-offset-2 active:bg-white/8"
                >
                  {card.design?.image ? (
                    <img
                      src={card.design.image}
                      alt={card.design.description ?? 'Card design'}
                      className="lw-card-art w-[60px] shrink-0 border border-border object-cover"
                    />
                  ) : (
                    <span className="lw-card-art flex w-[60px] shrink-0 items-center justify-center bg-white/8 text-muted-foreground">
                      <CreditCard className="size-4" />
                    </span>
                  )}
                  <div className="flex min-w-0 flex-1 flex-col items-start gap-1.5">
                    <span className="max-w-full truncate text-[15px] font-semibold leading-tight">
                      {title}
                    </span>
                    <Badge
                      variant={
                        card.blocked
                          ? 'destructive'
                          : card.lightningAddress
                            ? 'tone'
                            : 'secondary'
                      }
                      className="h-5 px-2 text-[11px]"
                    >
                      {card.blocked
                        ? 'Blocked'
                        : card.lightningAddress
                          ? 'Paired'
                          : 'Unpaired'}
                    </Badge>
                  </div>
                </button>
                <div className="shrink-0 pl-1 pr-4">
                  <BindingChip
                    label={chip.label}
                    tone={chip.tone}
                    disabled={!wallets}
                    onClick={() => setPicker(card)}
                  />
                </div>
              </div>
            </li>
          )
        })}
      </ul>

      <WalletPickerDrawer
        open={picker !== null}
        onOpenChange={o => !o && setPicker(null)}
        title="Bind card"
        rows={pickerRows}
        busy={updating}
      />
    </>
  )
}
