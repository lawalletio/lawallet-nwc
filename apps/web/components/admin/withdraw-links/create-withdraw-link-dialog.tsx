'use client'

import React, { useMemo, useState } from 'react'
import { CircleAlert, Plus, ShieldAlert, TriangleAlert } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { AmountHint, SATS_UNCLEAR } from '@/components/shared/amount-hint'
import { Spinner } from '@/components/ui/spinner'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { parseSats } from '@/lib/client/parse-amount'
import {
  useRemoteWalletBalance,
  useRemoteWallets
} from '@/lib/client/hooks/use-remote-wallets'
import {
  useWithdrawLinkMutations,
  type WithdrawLinkDetail
} from '@/lib/client/hooks/use-withdraw-links'
import {
  WITHDRAW_LINK_DESCRIPTION_MAX,
  WITHDRAW_LINK_MAX_SATS,
  WITHDRAW_LINK_MIN_LIFETIME_MS
} from '@/lib/validation/schemas'

const HOUR = 60 * 60_000
const PRESETS = [
  { value: '1h', label: '1 hour', ms: HOUR },
  { value: '24h', label: '1 day', ms: 24 * HOUR },
  { value: '7d', label: '7 days', ms: 7 * 24 * HOUR },
  { value: '30d', label: '30 days', ms: 30 * 24 * HOUR },
  { value: 'custom', label: 'Custom', ms: 0 }
] as const
type Preset = (typeof PRESETS)[number]['value']

function expiryOf(preset: Preset, custom: string): string {
  return (
    preset === 'custom'
      ? new Date(custom)
      : new Date(Date.now() + PRESETS.find(p => p.value === preset)!.ms)
  ).toISOString()
}

/** `datetime-local` wants local wall time without an offset. */
function toLocalInput(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function CreateWithdrawLinkDialog({
  onCreated
}: {
  onCreated: (link: WithdrawLinkDetail) => void
}) {
  const [open, setOpen] = useState(false)
  const [walletId, setWalletId] = useState('')
  const [amount, setAmount] = useState('')
  const [preset, setPreset] = useState<Preset>('24h')
  const [custom, setCustom] = useState('')
  const [description, setDescription] = useState('')
  const [openedAt, setOpenedAt] = useState(0)
  const { data: wallets } = useRemoteWallets()
  const { create, loading } = useWithdrawLinkMutations()

  const activeWallets = useMemo(
    () => (wallets ?? []).filter(w => w.status === 'ACTIVE'),
    [wallets]
  )
  // Default to the primary wallet once the list arrives.
  const selectedId =
    walletId ||
    activeWallets.find(w => w.isDefault)?.id ||
    activeWallets[0]?.id ||
    ''
  const { data: balanceRead } = useRemoteWalletBalance(
    open && selectedId ? selectedId : null
  )
  const unreachable = balanceRead?.reachable === false
  // The 0 that comes with an unreachable wallet is not its balance.
  const balance = unreachable ? null : balanceRead

  const understood = parseSats(amount)
  const sats = understood ?? 0
  const amountValid = sats > 0 && sats <= WITHDRAW_LINK_MAX_SATS
  // Presets are always far enough out; only a custom time needs checking,
  // against the clock read when the dialog opened (render stays pure — the
  // server re-checks at submit).
  const customAt = new Date(custom).getTime()
  const expiryValid =
    preset !== 'custom' ||
    (!Number.isNaN(customAt) &&
      customAt - openedAt >= WITHDRAW_LINK_MIN_LIFETIME_MS)
  const overBalance =
    amountValid && balance != null && sats > balance.balanceSats

  function reset() {
    setAmount('')
    setDescription('')
    setPreset('24h')
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (!selectedId || !amountValid || !expiryValid) return
    try {
      const link = await create({
        remoteWalletId: selectedId,
        amountSats: sats,
        // Recomputed at submit so a dialog left open doesn't shorten a preset.
        expiresAt: expiryOf(preset, custom),
        description: description.trim() || undefined
      })
      toast.success('Withdraw link created')
      setOpen(false)
      reset()
      onCreated(link)
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : 'Could not create the link'
      )
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={next => {
        if (next) {
          const now = Date.now()
          setOpenedAt(now)
          setCustom(toLocalInput(new Date(now + 24 * HOUR)))
        }
        setOpen(next)
      }}
    >
      <DialogTrigger asChild>
        <Button>
          <Plus />
          New link
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-md">
        <form onSubmit={handleSubmit} className="flex flex-col gap-5">
          <DialogHeader>
            <DialogTitle>New withdraw link</DialogTitle>
            <DialogDescription>
              A single-use link anyone can claim for a fixed amount, paid from
              one of your wallets.
            </DialogDescription>
          </DialogHeader>

          <div className="flex flex-col gap-5">
            <div className="flex flex-col gap-2">
              <Label htmlFor="wl-wallet">Pay from</Label>
              <Select
                value={selectedId}
                onValueChange={setWalletId}
                disabled={loading || activeWallets.length === 0}
              >
                <SelectTrigger id="wl-wallet">
                  <SelectValue
                    placeholder={
                      wallets && activeWallets.length === 0
                        ? 'No active wallets'
                        : 'Select a wallet'
                    }
                  />
                </SelectTrigger>
                <SelectContent>
                  {activeWallets.map(w => (
                    <SelectItem key={w.id} value={w.id}>
                      {w.name}
                      <span className="ml-2 font-mono text-xs text-subtle">
                        {w.type}
                      </span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-xs leading-relaxed text-subtle tabular-nums">
                {balance
                  ? `Balance: ${balance.balanceSats.toLocaleString()} sats`
                  : unreachable
                    ? 'Balance unavailable: the wallet did not answer.'
                    : 'The wallet must be able to send payments.'}
              </p>
            </div>

            <div className="flex flex-col gap-2">
              <Label htmlFor="wl-amount">Amount</Label>
              <div className="relative">
                <Input
                  id="wl-amount"
                  inputMode="numeric"
                  placeholder="1000"
                  value={amount}
                  onChange={e => setAmount(e.target.value)}
                  aria-invalid={amount.trim() !== '' && understood === null}
                  aria-describedby="wl-amount-hint"
                  disabled={loading}
                  className="pr-14 text-lg tabular-nums"
                  autoComplete="off"
                />
                <span className="pointer-events-none absolute right-4 top-1/2 -translate-y-1/2 text-sm text-muted-foreground">
                  sats
                </span>
              </div>
              <AmountHint
                id="wl-amount-hint"
                text={amount}
                understood={
                  understood === null
                    ? null
                    : `${understood.toLocaleString()} sats`
                }
                error={SATS_UNCLEAR}
              />
              {overBalance && (
                <p className="flex animate-fade items-start gap-1.5 text-xs leading-relaxed text-warning">
                  <TriangleAlert
                    className="mt-0.5 size-3.5 shrink-0"
                    aria-hidden
                  />
                  More than this wallet holds right now — the claim will fail
                  unless it’s topped up first.
                </p>
              )}
            </div>

            <div className="flex flex-col gap-2">
              <Label>Expires in</Label>
              {/* One segmented tray: five short labels fit a phone on one row. */}
              <ToggleGroup
                type="single"
                size="sm"
                value={preset}
                onValueChange={v => v && setPreset(v as Preset)}
                className="w-full"
                disabled={loading}
              >
                {PRESETS.map(p => (
                  <ToggleGroupItem
                    key={p.value}
                    value={p.value}
                    className="min-w-0 flex-1 whitespace-nowrap px-1.5 text-xs"
                  >
                    {p.label}
                  </ToggleGroupItem>
                ))}
              </ToggleGroup>
              {preset === 'custom' && (
                <Input
                  type="datetime-local"
                  value={custom}
                  min={toLocalInput(
                    new Date(openedAt + WITHDRAW_LINK_MIN_LIFETIME_MS)
                  )}
                  onChange={e => setCustom(e.target.value)}
                  disabled={loading}
                  aria-invalid={!expiryValid}
                  className="animate-field-in"
                />
              )}
              {!expiryValid && (
                <p className="flex animate-fade items-center gap-1.5 text-xs text-danger">
                  <CircleAlert className="size-3.5 shrink-0" aria-hidden />
                  Pick a time at least 5 minutes from now.
                </p>
              )}
            </div>

            <div className="flex flex-col gap-2">
              <Label htmlFor="wl-note">
                Note
                <span className="font-normal text-subtle"> (optional)</span>
              </Label>
              <Input
                id="wl-note"
                placeholder="Happy birthday"
                maxLength={WITHDRAW_LINK_DESCRIPTION_MAX}
                value={description}
                onChange={e => setDescription(e.target.value)}
                disabled={loading}
              />
            </div>

            <div className="lw-tint lw-tint-warning flex items-start gap-3 rounded-xl px-4 py-3.5 text-sm leading-relaxed">
              <ShieldAlert
                className="mt-0.5 size-4 shrink-0 text-warning"
                aria-hidden
              />
              <p className="text-muted-foreground">
                Whoever holds the link can claim it. The sats are not set aside:
                they leave your wallet (plus routing fees) only when the link is
                claimed. You can reclaim it any time before then.
              </p>
            </div>
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setOpen(false)}
              disabled={loading}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              disabled={loading || !selectedId || !amountValid || !expiryValid}
            >
              {loading ? (
                <>
                  <Spinner size={16} />
                  Creating…
                </>
              ) : (
                'Create link'
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
