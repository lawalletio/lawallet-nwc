'use client'

import { ExternalLink, ShieldAlert } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { CopyButton } from '@/components/ui/copy-button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { Skeleton } from '@/components/ui/skeleton'
import { QrDisplay } from '@/components/wallet/shared/qr-display'
import {
  useWithdrawLink,
  type WithdrawLinkDetail
} from '@/lib/client/hooks/use-withdraw-links'
import { WithdrawLinkStatusBadge } from './withdraw-link-status-badge'

/**
 * The QR + URLs of one link. Opens straight after creation (with the fresh
 * detail) or later from the list (fetches the detail by id).
 */
export function WithdrawLinkShareDialog({
  linkId,
  initial,
  open,
  onOpenChange
}: {
  linkId: string | null
  initial?: WithdrawLinkDetail | null
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { data: fetched, error } = useWithdrawLink(
    open && !initial && linkId ? linkId : null
  )
  const link = initial ?? fetched

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Share withdraw link</DialogTitle>
          <DialogDescription>
            Any camera opens the claim page; Lightning wallets read the LNURL
            inside the same QR.
          </DialogDescription>
        </DialogHeader>

        {error ? (
          <p className="rounded-md border border-destructive/50 bg-destructive/10 p-3 text-sm text-destructive">
            Couldn’t load this link: {error.message}
          </p>
        ) : !link ? (
          <div className="flex flex-col items-center gap-4 py-2">
            <Skeleton className="size-[272px] rounded-2xl" />
            <Skeleton className="h-9 w-full" />
          </div>
        ) : (
          <div
            key={link.id}
            className="flex min-w-0 flex-col gap-5 animate-in fade-in-0 zoom-in-95 duration-300"
          >
            <div className="flex items-baseline justify-between gap-3">
              <p className="text-3xl font-semibold tabular-nums">
                {link.amountSats.toLocaleString()}
                <span className="ml-1.5 text-base font-normal text-muted-foreground">
                  sats
                </span>
              </p>
              <WithdrawLinkStatusBadge status={link.status} />
            </div>

            <QrDisplay value={link.shareUrl} size={240} />

            <div className="flex flex-col gap-2 text-sm">
              <UrlRow label="Claim page" value={link.landingUrl} />
              <UrlRow label="LNURL" value={link.lnurl} />
            </div>

            <div className="flex items-start gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-200">
              <ShieldAlert className="mt-0.5 size-4 shrink-0 text-amber-400" />
              <p>
                Whoever has this link or QR can claim the sats — share it only
                with the person it’s meant for. Expires{' '}
                {new Date(link.expiresAt).toLocaleString()}.
              </p>
            </div>

            <Button asChild variant="outline" className="gap-2">
              <a href={link.landingUrl} target="_blank" rel="noreferrer">
                <ExternalLink className="size-4" />
                Open claim page
              </a>
            </Button>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}

function UrlRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center gap-2 rounded-md border bg-muted/40 px-3 py-2">
      <span className="w-20 shrink-0 text-xs text-muted-foreground">
        {label}
      </span>
      <code className="min-w-0 flex-1 truncate font-mono text-xs">{value}</code>
      <CopyButton value={value} label={label} />
    </div>
  )
}
