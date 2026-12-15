'use client'

import { ExternalLink, ShieldAlert, TriangleAlert } from 'lucide-react'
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
          <div className="lw-tint lw-tint-danger flex animate-fade items-start gap-3 rounded-xl px-4 py-3.5 text-sm">
            <TriangleAlert
              className="mt-0.5 size-4 shrink-0 text-danger"
              aria-hidden
            />
            <p>Couldn’t load this link: {error.message}</p>
          </div>
        ) : !link ? (
          <div className="flex flex-col items-center gap-4 py-2">
            <Skeleton className="size-[272px] rounded-3xl" />
            <Skeleton className="h-[46px] w-full rounded-pill" />
          </div>
        ) : (
          <div
            key={link.id}
            className="flex min-w-0 animate-fade flex-col gap-5"
          >
            <div className="flex items-baseline justify-between gap-3">
              <p className="lw-balance text-4xl">
                {link.amountSats.toLocaleString()}
                <span className="ml-1.5 text-base font-normal tracking-normal text-muted-foreground">
                  sats
                </span>
              </p>
              <WithdrawLinkStatusBadge status={link.status} />
            </div>

            <QrDisplay value={link.shareUrl} size={240} />

            <div className="flex flex-col gap-2">
              <UrlRow label="Claim page" value={link.landingUrl} />
              <UrlRow label="LNURL" value={link.lnurl} />
            </div>

            <div className="lw-tint lw-tint-warning flex items-start gap-3 rounded-xl px-4 py-3.5 text-sm leading-relaxed">
              <ShieldAlert
                className="mt-0.5 size-4 shrink-0 text-warning"
                aria-hidden
              />
              <p className="text-muted-foreground">
                Whoever has this link or QR can claim the sats — share it only
                with the person it’s meant for. Expires{' '}
                {new Date(link.expiresAt).toLocaleString()}.
              </p>
            </div>

            <Button asChild variant="outline">
              <a href={link.landingUrl} target="_blank" rel="noreferrer">
                <ExternalLink />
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
    <div className="lw-inset flex min-w-0 items-center gap-3 rounded-xl py-1.5 pl-4 pr-1.5">
      <span className="w-20 shrink-0 text-xs text-subtle">{label}</span>
      <code className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">
        {value}
      </code>
      <CopyButton value={value} label={label} />
    </div>
  )
}
