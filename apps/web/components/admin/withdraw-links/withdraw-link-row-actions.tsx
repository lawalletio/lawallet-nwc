'use client'

import { useState } from 'react'
import { MoreHorizontal, QrCode, Undo2 } from 'lucide-react'
import { toast } from 'sonner'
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
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import {
  useWithdrawLinkMutations,
  type WithdrawLinkData
} from '@/lib/client/hooks/use-withdraw-links'

export function WithdrawLinkRowActions({
  link,
  onShowQr
}: {
  link: WithdrawLinkData
  onShowQr: () => void
}) {
  const [confirm, setConfirm] = useState(false)
  const { reclaim, loading } = useWithdrawLinkMutations()
  // Only an idle link can be reclaimed: a PENDING claim may already be paying.
  const canReclaim = link.status === 'ACTIVE' || link.status === 'EXPIRED'
  const canShare = link.status === 'ACTIVE' || link.status === 'PENDING'

  async function handleReclaim() {
    try {
      await reclaim(link.id)
      toast.success('Link reclaimed — it can no longer be claimed')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not reclaim')
    } finally {
      setConfirm(false)
    }
  }

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon" aria-label="Link actions">
            <MoreHorizontal className="size-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={onShowQr} disabled={!canShare}>
            <QrCode className="mr-2 size-4" />
            Show QR & link
          </DropdownMenuItem>
          <DropdownMenuItem
            onSelect={() => setConfirm(true)}
            disabled={!canReclaim}
            className="text-destructive focus:text-destructive"
          >
            <Undo2 className="mr-2 size-4" />
            {link.status === 'PENDING' ? 'Claim in progress' : 'Reclaim'}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <AlertDialog open={confirm} onOpenChange={setConfirm}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Reclaim this link?</AlertDialogTitle>
            <AlertDialogDescription>
              The {link.amountSats.toLocaleString()} sats stay in your wallet
              and anyone opening the link will see it was cancelled. This can’t
              be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={loading}>Keep it</AlertDialogCancel>
            <AlertDialogAction
              onClick={e => {
                e.preventDefault()
                void handleReclaim()
              }}
              disabled={loading}
            >
              Reclaim
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
