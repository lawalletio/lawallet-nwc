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
import { Button, buttonVariants } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { Spinner } from '@/components/ui/spinner'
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
          <Button
            variant="ghost"
            size="icon-sm"
            className="relative text-muted-foreground before:absolute before:-inset-[5px] hover:text-foreground"
            aria-label="Link actions"
          >
            <MoreHorizontal />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-56">
          <DropdownMenuItem onSelect={onShowQr} disabled={!canShare}>
            <QrCode />
            Show QR & link
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            onSelect={() => setConfirm(true)}
            disabled={!canReclaim}
            className="text-danger focus:text-danger"
          >
            <Undo2 />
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
              className={buttonVariants({ variant: 'destructive' })}
            >
              {loading && <Spinner className="size-4" />}
              Reclaim
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
