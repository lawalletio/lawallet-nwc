'use client'

import React, { useState } from 'react'
import { AtSign, Star } from 'lucide-react'
import { toast } from 'sonner'
import {
  useAddressMutations,
  type WalletAddress
} from '@/lib/client/hooks/use-wallet-addresses'
import type { RemoteWalletData } from '@/lib/client/hooks/use-remote-wallets'
import { BindingChip, type BindingTone } from './binding-chip'
import { WalletPickerDrawer, type PickerRow } from './wallet-picker-drawer'

interface Props {
  addresses: WalletAddress[]
  /** Null until they are read: without them nothing can be bound or unbound. */
  wallets: RemoteWalletData[] | null
  /** Open the shared detail dialog for this address. */
  onOpenDetail: (username: string) => void
}

/** Resolve the chip label + tone for an address's current binding. */
function chipFor(
  addr: WalletAddress,
  wallets: RemoteWalletData[] | null
): { label: string; tone: BindingTone } {
  if (addr.mode === 'CUSTOM_NWC') {
    const w = wallets?.find(w => w.id === addr.remoteWalletId)
    return {
      label: w?.name ?? addr.remoteWalletName ?? 'Unknown wallet',
      tone: 'bound'
    }
  }
  if (addr.mode === 'ALIAS') return { label: 'Alias', tone: 'none' }
  if (addr.mode === 'PROXY_ALIAS')
    return { label: 'Deferred proxy', tone: 'none' }
  return { label: 'Idle', tone: 'none' }
}

/**
 * Addresses tab (mobile). One row per Lightning Address: identity +
 * mode badge + tappable bound-wallet chip. Tapping the chip opens a
 * bottom-sheet picker that rebinds via the same
 * `PUT /api/wallet/addresses/:username` the desktop canvas uses
 * (CUSTOM_NWC / IDLE).
 * Tapping the row body opens the
 * shared detail dialog.
 */
export function AddressTab({ addresses, wallets, onOpenDetail }: Props) {
  const { updateAddress, updating } = useAddressMutations()
  // The address whose picker sheet is open (null = closed).
  const [picker, setPicker] = useState<WalletAddress | null>(null)

  async function rebind(
    addr: WalletAddress,
    choice:
      | { kind: 'wallet'; walletId: string }
      | { kind: 'default' }
      | { kind: 'idle' }
  ) {
    try {
      if (choice.kind === 'wallet') {
        await updateAddress(addr.username, {
          mode: 'CUSTOM_NWC',
          remoteWalletId: choice.walletId
        })
      } else {
        await updateAddress(addr.username, { mode: 'IDLE' })
      }
      toast.success(`${addr.username} updated`)
      setPicker(null)
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : 'Could not update address'
      )
    }
  }

  const pickerRows: PickerRow[] =
    picker && wallets
      ? [
          ...wallets.map(w => ({
            key: w.id,
            label: w.name,
            sublabel: w.isDefault ? 'Primary wallet' : w.type,
            active:
              picker.mode === 'CUSTOM_NWC' && picker.remoteWalletId === w.id,
            tone: 'wallet' as const,
            onSelect: () => rebind(picker, { kind: 'wallet', walletId: w.id })
          })),
          {
            key: '__idle__',
            label: 'Disconnect',
            sublabel: 'No wallet (idle)',
            active: picker.mode === 'IDLE',
            tone: 'danger' as const,
            onSelect: () => rebind(picker, { kind: 'idle' })
          }
        ]
      : []

  if (addresses.length === 0) {
    return (
      <div className="flex flex-col items-center gap-3 px-1 py-12 text-center">
        <span className="grid size-11 place-items-center rounded-full bg-white/8 text-muted-foreground">
          <AtSign className="size-5" />
        </span>
        <p className="text-sm text-muted-foreground">
          No Lightning addresses yet.
        </p>
      </div>
    )
  }

  return (
    <>
      <ul className="stagger-in flex flex-col gap-2.5">
        {addresses.map(addr => {
          const chip = chipFor(addr, wallets)
          return (
            <li key={addr.username}>
              <div className="lw-card flex w-full items-center rounded-2xl">
                <button
                  type="button"
                  aria-label={`Open ${addr.username} details`}
                  onClick={() => onOpenDetail(addr.username)}
                  className="flex min-h-16 min-w-0 flex-1 items-center gap-3 rounded-l-2xl py-3 pl-4 pr-3 text-left transition-colors hover:bg-white/5 focus-visible:-outline-offset-2 active:bg-white/8"
                >
                  {/* The address IS Lightning: its icon carries the
                      network colour. */}
                  <span className="grid size-[38px] shrink-0 place-items-center rounded-full bg-lw-lightning/16 text-lw-lightning-light">
                    <AtSign className="size-4" />
                  </span>
                  <div className="flex min-w-0 flex-1 flex-col">
                    <span className="flex items-center gap-1 text-[15px] font-semibold leading-tight">
                      <span className="truncate">{addr.username}</span>
                      {addr.isPrimary && (
                        <Star
                          className="size-3 shrink-0 fill-tone-light text-tone-light"
                          aria-label="Primary"
                        />
                      )}
                    </span>
                    <span className="lw-label mt-1.5 truncate text-[10px] text-subtle">
                      {addr.mode}
                    </span>
                  </div>
                </button>
                <div className="shrink-0 pl-1 pr-4">
                  <BindingChip
                    label={chip.label}
                    tone={chip.tone}
                    disabled={!wallets}
                    onClick={() => setPicker(addr)}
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
        title={picker ? `Bind ${picker.username}` : 'Bind address'}
        rows={pickerRows}
        busy={updating}
      />
    </>
  )
}
