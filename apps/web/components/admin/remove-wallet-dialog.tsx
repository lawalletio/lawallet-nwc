'use client'

import React, { useState } from 'react'
import { toast } from 'sonner'
import { buttonVariants } from '@/components/ui/button'
import { Alert, AlertDescription } from '@/components/ui/alert'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from '@/components/ui/alert-dialog'
import { Spinner } from '@/components/ui/spinner'
import { useMyCards } from '@/lib/client/hooks/use-cards'
import {
  confirmationNeeded,
  useRemoteWalletMutations,
  type RemovalConfirmation,
  type RemoteWalletData,
  type UnresolvedPayments
} from '@/lib/client/hooks/use-remote-wallets'
import {
  useMyAddresses,
  type WalletAddress
} from '@/lib/client/hooks/use-wallet-addresses'

interface RemoveWalletDialogProps {
  wallet: RemoteWalletData
  /** Drops an archived wallet for good instead of the soft delete. */
  permanent?: boolean
  open: boolean
  onOpenChange: (open: boolean) => void
  onRemoved?: () => void
}

/**
 * Confirms retiring a wallet, saying what becomes of the cards and addresses
 * on it before the click.
 *
 * The server refuses when the wallet holds sats or does not answer, and when it
 * left payments that never got a result. The dialog then says so and the next
 * click confirms exactly that; the server asks for one at a time, and again if
 * it changed meanwhile.
 */
export function RemoveWalletDialog(props: RemoveWalletDialogProps) {
  return (
    <AlertDialog open={props.open} onOpenChange={props.onOpenChange}>
      <AlertDialogContent>
        <RemoveWallet {...props} />
      </AlertDialogContent>
    </AlertDialog>
  )
}

/** Mounted while the dialog is open, so every opening starts afresh. */
function RemoveWallet({
  wallet,
  permanent = false,
  onOpenChange,
  onRemoved
}: RemoveWalletDialogProps) {
  const [confirmed, setConfirmed] = useState<RemovalConfirmation>({})
  const { balance, unresolved } = confirmed
  const { deleteWallet, permanentlyDeleteWallet, loading } =
    useRemoteWalletMutations()
  const addresses = useMyAddresses()
  const cards = useMyCards()
  const failed = addresses.error || cards.error
  const checking = !failed && (!addresses.data || !cards.data)

  async function handleRemove() {
    const remove = permanent ? permanentlyDeleteWallet : deleteWallet
    try {
      await remove(wallet.id, confirmed)
      toast.success(`“${wallet.name}” ${permanent ? 'removed' : 'deleted'}`)
      onOpenChange(false)
      onRemoved?.()
    } catch (err) {
      const needed = confirmationNeeded(err)
      if (needed) {
        setConfirmed({ ...confirmed, ...needed })
        return
      }
      toast.error(
        err instanceof Error && err.message
          ? err.message
          : `Couldn’t ${permanent ? 'remove' : 'delete'} wallet`
      )
    }
  }

  return (
    <>
      <AlertDialogHeader>
        <AlertDialogTitle>
          {permanent
            ? `Remove “${wallet.name}” permanently?`
            : `Delete “${wallet.name}”?`}
        </AlertDialogTitle>
        <AlertDialogDescription>
          {permanent
            ? 'This deletes the archived wallet and its history for good. This can’t be undone.'
            : 'It disappears from this list. The record is kept for audit and cannot be re-enabled.'}
        </AlertDialogDescription>
      </AlertDialogHeader>
      <div className="flex flex-col gap-1 text-sm" aria-live="polite">
        {checking ? (
          <span className="flex items-center gap-2 text-muted-foreground">
            <Spinner className="size-4" />
            Checking what uses this wallet…
          </span>
        ) : addresses.data && cards.data ? (
          removalEffects(wallet.id, addresses.data, cards.data).map(line => (
            <p key={line}>{line}</p>
          ))
        ) : (
          <p>
            Could not check what uses this wallet. Its cards and addresses move
            to your primary wallet, or stop working if there is none.
          </p>
        )}
      </div>
      {unresolved && (
        <Alert variant="warning">
          <AlertDescription>
            {leftUnfinished(unresolved, permanent).map(line => (
              <p key={line}>{line}</p>
            ))}
          </AlertDescription>
        </Alert>
      )}
      {balance !== undefined && (
        <Alert variant="warning">
          <AlertDescription>
            {balance === null
              ? 'This wallet did not answer, so it may still hold sats. If you remove it you lose access to them from here.'
              : `This wallet still holds ${balance.toLocaleString('en-US')} sats. If you remove it you lose access to them from here.`}
          </AlertDescription>
        </Alert>
      )}
      <AlertDialogFooter>
        <AlertDialogCancel disabled={loading}>Cancel</AlertDialogCancel>
        <AlertDialogAction
          onClick={e => {
            // Stay open until the server answers.
            e.preventDefault()
            handleRemove()
          }}
          disabled={loading || checking}
          className={buttonVariants({ variant: 'destructive' })}
        >
          {loading && <Spinner className="size-4" />}
          {balance !== undefined || unresolved
            ? 'Remove anyway'
            : permanent
              ? 'Remove permanently'
              : 'Delete'}
        </AlertDialogAction>
      </AlertDialogFooter>
    </>
  )
}

/** What removing the wallet means for what it never finished. */
function leftUnfinished(
  { unknownResult, notForwarded, cards }: UnresolvedPayments,
  permanent: boolean
): string[] {
  const lines: string[] = []
  if (unknownResult > 0) {
    lines.push(
      unknownResult === 1
        ? '1 payment or automatic forward from this wallet had no final result in over 30 days. It stays that way: nothing is sent again or refunded, and without this wallet you may never know how it ended.'
        : `${unknownResult} payments or automatic forwards from this wallet had no final result in over 30 days. They stay that way: nothing is sent again or refunded, and without this wallet you may never know how they ended.`
    )
  }
  if (cards > 0) {
    const one = cards === 1
    const made = `${one ? '1 card made one' : `${cards} cards made some`} of those payments`
    lines.push(
      permanent
        ? `${made}. ${one ? 'Its result' : 'Their results'} can no longer arrive, so ${one ? 'that card' : 'those cards'} will not pay again, from any wallet.`
        : `${made} and cannot pay, from any wallet, until ${one ? 'its result arrives' : 'their results arrive'}.`
    )
  }
  if (notForwarded > 0) {
    lines.push(
      `${notForwarded === 1 ? '1 automatic forward was' : `${notForwarded} automatic forwards were`} never completed: money received over 30 days ago was not forwarded and will not be.`
    )
  }
  return lines
}

/** What the server does with the cards and addresses of a removed wallet. */
function removalEffects(
  walletId: string,
  addresses: WalletAddress[],
  cards: Array<{
    remoteWalletId?: string | null
    disabled?: boolean
    blocked?: boolean
  }>
): string[] {
  const isOnIt = (address: WalletAddress) =>
    address.mode === 'CUSTOM_NWC' && address.remoteWalletId === walletId
  const primary = addresses.find(address => address.isPrimary)
  const removesPrimary = !!primary && isOnIt(primary)
  // NONE also covers a primary wallet that is disabled or gone.
  const usable = primary && !removesPrimary && primary.nwcMode !== 'NONE'
  const target = usable ? `“${primary.remoteWalletName}”` : null

  // Cards with no wallet of their own already pay from the primary one.
  const moved = cards.filter(
    card =>
      card.remoteWalletId === walletId ||
      (removesPrimary && !card.remoteWalletId)
  )
  const others = addresses.filter(a => !a.isPrimary && isOnIt(a)).length
  const cardCount = `${moved.length} ${moved.length === 1 ? 'card' : 'cards'}`
  const addressCount = `${others} ${others === 1 ? 'address' : 'addresses'}`

  const lines: string[] = []
  if (removesPrimary) {
    lines.push(
      `This is your primary wallet: ${primary.username} stops receiving until you choose another one.`
    )
  }
  if (moved.length > 0) {
    lines.push(
      !target
        ? `${cardCount} will stop paying until you choose a primary wallet.`
        : primary?.nwcMode === 'RECEIVE'
          ? `${cardCount} will use ${target}, which is set to receive only, so they may stop paying.`
          : `${cardCount} will pay from ${target}.`
    )
  }
  if (others > 0) {
    lines.push(
      target
        ? `${addressCount} will receive in ${target}.`
        : `${addressCount} will stop receiving until you connect another wallet.`
    )
  }
  if (moved.some(card => card.disabled || card.blocked)) {
    lines.push('Disabled or blocked cards stay that way.')
  }
  return lines.length > 0 ? lines : ['No card or address uses this wallet.']
}
