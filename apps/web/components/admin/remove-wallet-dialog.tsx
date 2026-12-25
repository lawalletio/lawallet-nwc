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
import {
  unconfirmedBalance,
  useRemoteWalletMutations,
  type RemoteWalletData
} from '@/lib/client/hooks/use-remote-wallets'

/**
 * Confirms retiring a wallet: the soft delete of the wallets list, or with
 * `permanent` the final removal of an archived one.
 *
 * The server refuses when the wallet holds sats or does not answer. The dialog
 * then says so and the next click confirms exactly that reading; if it changed
 * meanwhile the server refuses again with the new one.
 */
export function RemoveWalletDialog({
  wallet,
  permanent = false,
  open,
  onOpenChange,
  onRemoved
}: {
  wallet: RemoteWalletData
  permanent?: boolean
  open: boolean
  onOpenChange: (open: boolean) => void
  onRemoved?: () => void
}) {
  // undefined: nothing to confirm yet; null: the wallet did not answer.
  const [balance, setBalance] = useState<number | null>()
  const { deleteWallet, permanentlyDeleteWallet, loading } =
    useRemoteWalletMutations()

  function changeOpen(next: boolean) {
    setBalance(undefined)
    onOpenChange(next)
  }

  async function handleRemove() {
    const remove = permanent ? permanentlyDeleteWallet : deleteWallet
    try {
      await remove(wallet.id, balance)
      toast.success(`“${wallet.name}” ${permanent ? 'removed' : 'deleted'}`)
      changeOpen(false)
      onRemoved?.()
    } catch (err) {
      const held = unconfirmedBalance(err)
      if (held !== undefined) {
        setBalance(held)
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
    <AlertDialog open={open} onOpenChange={changeOpen}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {permanent
              ? `Remove “${wallet.name}” permanently?`
              : `Delete “${wallet.name}”?`}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {permanent
              ? 'This deletes the archived wallet and its history for good. This can’t be undone.'
              : 'The wallet is soft-deleted: it disappears from this list and any Lightning addresses or Cards bound to it will fall back to your primary wallet (or become unconfigured if you have none). The underlying record is kept for audit and cannot be re-enabled.'}
          </AlertDialogDescription>
        </AlertDialogHeader>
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
            disabled={loading}
            className={buttonVariants({ variant: 'destructive' })}
          >
            {loading && <Spinner className="size-4" />}
            {balance !== undefined
              ? 'Remove anyway'
              : permanent
                ? 'Remove permanently'
                : 'Delete'}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
