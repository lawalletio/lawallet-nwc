'use client'

import Image from 'next/image'
import { CircleAlert, Layers, Wallet, WifiOff } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Checkbox } from '@/components/ui/checkbox'
import { Fieldset, FieldsetLegend } from '@/components/ui/field'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { Skeleton } from '@/components/ui/skeleton'
import {
  useRemoteWalletBalance,
  type RemoteWalletData
} from '@/lib/client/hooks/use-remote-wallets'
import { cn } from '@/lib/utils'

/** Wallet access of a connection: null for every wallet, else the chosen ids. */
export type WalletSelection = string[] | null

/**
 * Least privilege by default: just the primary wallet. With no wallet at all
 * there is nothing to pick, so the app gets the ones added later.
 */
export function defaultWalletSelection(
  wallets: RemoteWalletData[]
): WalletSelection {
  const primary = wallets.find(w => w.isDefault) ?? wallets[0]
  return primary ? [primary.id] : null
}

/** Shown under the picker and used to gate Approve / Save. */
export function walletSelectionValid(selection: WalletSelection): boolean {
  return selection === null || selection.length > 0
}

// A choice as a panel: glass until chosen, then tinted in the page's tone
// (the same recipe as CheckboxCard).
const OPTION =
  'flex cursor-pointer select-none items-start gap-3 rounded-xl p-4 transition-[scale,background-color] active:scale-[0.985] active:duration-80 has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-40'
const OPTION_ON = 'lw-tint'
const OPTION_OFF = 'bg-white/5 inset-ring inset-ring-white/8 hover:bg-white/8'
const LEGEND = 'mb-3 text-[15px]'

/**
 * Picks which of the account's wallets an MCP connection may use: all of
 * them (including ones added later) or a chosen few. Used by the consent
 * screen and the Connected apps editor.
 */
export function WalletAccessPicker({
  wallets,
  loading,
  value,
  onChange,
  disabled
}: {
  wallets: RemoteWalletData[]
  loading: boolean
  value: WalletSelection
  onChange: (value: WalletSelection) => void
  disabled?: boolean
}) {
  const mode = value === null ? 'all' : 'selected'
  const selected = new Set(value ?? [])

  function setMode(next: string) {
    if (next === 'all') onChange(null)
    else onChange(defaultWalletSelection(wallets) ?? [])
  }

  function toggle(id: string, checked: boolean) {
    const ids = wallets
      .map(w => w.id)
      .filter(wid => (wid === id ? checked : selected.has(wid)))
    onChange(ids)
  }

  if (loading && wallets.length === 0) {
    return (
      <Fieldset className="gap-2.5">
        <FieldsetLegend className={LEGEND}>Wallets it can use</FieldsetLegend>
        {/* Both blocks breathe as one: a single loop in view. */}
        <div aria-hidden className="flex animate-pulse flex-col gap-2.5">
          <Skeleton className="h-[68px] w-full animate-none rounded-xl" />
          <Skeleton className="h-[68px] w-full animate-none rounded-xl" />
        </div>
      </Fieldset>
    )
  }

  if (wallets.length === 0) {
    return (
      <Fieldset className="gap-2.5">
        <FieldsetLegend className={LEGEND}>Wallets it can use</FieldsetLegend>
        <p className="lw-inset text-pretty rounded-2xl p-4 text-sm leading-snug text-muted-foreground">
          You have no wallets yet. The app will be able to use the wallets you
          add later; you can narrow this under Connected apps.
        </p>
      </Fieldset>
    )
  }

  return (
    <Fieldset className="gap-2.5">
      <FieldsetLegend className={LEGEND}>Wallets it can use</FieldsetLegend>
      <RadioGroup
        value={mode}
        onValueChange={setMode}
        disabled={disabled}
        aria-label="Wallet access"
        className="grid-cols-1 gap-2.5 sm:grid-cols-2"
      >
        <label
          className={cn(OPTION, mode === 'selected' ? OPTION_ON : OPTION_OFF)}
        >
          <RadioGroupItem value="selected" aria-label="Only selected wallets" />
          <span className="flex min-w-0 flex-col gap-1">
            <span className="flex items-center gap-1.5 text-[15px] font-semibold leading-snug text-foreground">
              <Wallet aria-hidden className="size-4 shrink-0 text-tone-light" />
              Only selected
            </span>
            <span className="text-[13px] leading-snug text-muted-foreground">
              Pick the wallets below.
            </span>
          </span>
        </label>
        <label className={cn(OPTION, mode === 'all' ? OPTION_ON : OPTION_OFF)}>
          <RadioGroupItem value="all" aria-label="All wallets" />
          <span className="flex min-w-0 flex-col gap-1">
            <span className="flex items-center gap-1.5 text-[15px] font-semibold leading-snug text-foreground">
              <Layers aria-hidden className="size-4 shrink-0 text-tone-light" />
              All wallets
            </span>
            <span className="text-[13px] leading-snug text-muted-foreground">
              Includes wallets you add later.
            </span>
          </span>
        </label>
      </RadioGroup>

      {/* Nothing to pick when every wallet is included. */}
      {mode === 'selected' && (
        <ul
          aria-label="Your wallets"
          className="lw-inset animate-fade flex flex-col divide-y divide-white/6 overflow-hidden rounded-2xl"
        >
          {wallets.map(wallet => (
            <WalletRow
              key={wallet.id}
              wallet={wallet}
              checked={selected.has(wallet.id)}
              disabled={disabled}
              onCheckedChange={checked => toggle(wallet.id, checked)}
            />
          ))}
        </ul>
      )}
      <p
        aria-live="polite"
        className={cn(
          'flex items-start gap-1.5 text-[13px] leading-snug',
          walletSelectionValid(value) ? 'text-muted-foreground' : 'text-danger'
        )}
      >
        {!walletSelectionValid(value) && (
          <CircleAlert aria-hidden className="mt-px size-3.5 shrink-0" />
        )}
        {value === null
          ? `The app can use all ${wallets.length} of your wallets, and any you add later.`
          : value.length === 0
            ? 'Select at least one wallet.'
            : `The app can only see and use ${value.length} of your ${wallets.length} wallets. The others stay invisible to it.`}
      </p>
    </Fieldset>
  )
}

/**
 * The wallet's kind at a glance: the LNCurl pixel mark or the NWC plug, the
 * same marks as the Android wallet. The NWC artwork has more padding, so it
 * is drawn larger to match visually.
 */
function WalletTypeIcon({ lncurl }: { lncurl: boolean }) {
  return (
    <span className="flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-white/8">
      <Image
        src={lncurl ? '/logos/wallet-lncurl.svg' : '/logos/wallet-nwc.png'}
        alt={lncurl ? 'LNCurl' : 'NWC'}
        width={32}
        height={32}
        className={lncurl ? 'size-6' : 'size-8'}
      />
    </span>
  )
}

function WalletRow({
  wallet,
  checked,
  disabled,
  onCheckedChange
}: {
  wallet: RemoteWalletData
  checked: boolean
  disabled?: boolean
  onCheckedChange: (checked: boolean) => void
}) {
  const active = wallet.status === 'ACTIVE'
  const { data: balance, loading } = useRemoteWalletBalance(
    active ? wallet.id : null
  )

  return (
    <li>
      <label
        className={cn(
          'flex min-h-16 cursor-pointer items-center gap-3 px-4 py-3 transition-colors hover:bg-white/5',
          checked && 'bg-primary/10 hover:bg-primary/14',
          disabled && 'cursor-not-allowed'
        )}
      >
        <Checkbox
          checked={checked}
          onCheckedChange={value => onCheckedChange(value === true)}
          disabled={disabled}
          aria-label={wallet.name}
        />
        <WalletTypeIcon lncurl={wallet.provider === 'lncurl'} />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="truncate text-[15px] font-medium text-foreground">
            {wallet.name}
          </span>
          {/* The icon shows the kind (NWC or LNCurl); badges only add state. */}
          {(wallet.isDefault || !active) && (
            <span className="flex flex-wrap items-center gap-1">
              {wallet.isDefault && <Badge variant="tone">Primary</Badge>}
              {!active && (
                <Badge
                  variant="outline"
                  className="capitalize text-muted-foreground"
                >
                  {wallet.status.toLowerCase()}
                </Badge>
              )}
            </span>
          )}
        </span>
        <span className="shrink-0 text-right text-[13px] tabular-nums text-muted-foreground">
          {!active ? null : loading && !balance ? (
            // Still on purpose: a shimmer per row would be a wall of loops.
            <span
              aria-hidden
              className="block h-3.5 w-14 rounded-md bg-white/7"
            />
          ) : balance && balance.reachable !== false ? (
            <>
              <span className="text-[15px] font-semibold text-foreground">
                {balance.balanceSats.toLocaleString()}
              </span>{' '}
              sats
            </>
          ) : (
            <span className="inline-flex items-center gap-1.5 text-subtle">
              <WifiOff aria-hidden className="size-3.5" />
              Offline
            </span>
          )}
        </span>
      </label>
    </li>
  )
}
