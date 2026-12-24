'use client'

import React, { useEffect, useState } from 'react'
import { Copy, Lock, QrCode, TriangleAlert } from 'lucide-react'
import { QRCodeSVG } from '@/components/ui/qr-code'
import { toast } from 'sonner'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { useAuth } from '@/components/admin/auth-context'
import { ApiClientError } from '@/lib/client/api-client'
import { copyText } from '@/components/ui/copy-text'

type MintState = 'loading' | 'ready' | 'used' | 'error'

/**
 * Modal that renders a single-use, replay-protected BoltCard programming QR.
 *
 * Each time it opens it asks the server (POST /api/cards/:id/write-token) to
 * mint a fresh one-time token and returns the tokenized
 * `GET /api/cards/:id/write?token=…` URL. The boltcard-nfc-card-creator app
 * scans it, fetches the keys + lnurlw_base, and programs the card — and that
 * first fetch consumes the token, so the URL can't be replayed to re-extract
 * the keys.
 *
 * Minting is only possible while the card is still "fresh" (never tapped); a
 * card already in use returns 409 and we show the locked state instead of a QR.
 */
export function BoltcardQrDialog({
  cardId,
  open,
  onOpenChange
}: {
  cardId: string
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { apiClient } = useAuth()
  const [state, setState] = useState<MintState>('loading')
  const [url, setUrl] = useState<string | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  // Mint a fresh token every time the dialog opens. Re-opening invalidates the
  // previous QR (the server replaces the outstanding token), so an old
  // screenshot stops working — part of the replay protection.
  useEffect(() => {
    if (!open) return
    let cancelled = false
    setState('loading')
    setUrl(null)
    setErrorMsg(null)

    apiClient
      .post<{ url: string; expiresAt: string }>(
        `/api/cards/${cardId}/write-token`,
        {}
      )
      .then(res => {
        if (cancelled) return
        setUrl(res.url)
        setState('ready')
      })
      .catch(err => {
        if (cancelled) return
        if (err instanceof ApiClientError && err.status === 409) {
          setState('used')
        } else {
          setErrorMsg(
            err instanceof Error
              ? err.message
              : 'Could not generate the programming link.'
          )
          setState('error')
        }
      })

    return () => {
      cancelled = true
    }
  }, [open, cardId, apiClient])

  async function handleCopy() {
    if (!url) return
    if (await copyText(url)) {
      toast.success('URL copied')
    } else {
      toast.error('Could not copy')
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[420px]">
        <DialogHeader className="items-center text-center">
          <div className="mb-3 flex size-12 items-center justify-center rounded-full bg-primary/12 text-tone-light">
            <QrCode className="size-5" aria-hidden />
          </div>
          <DialogTitle>Program BoltCard</DialogTitle>
          <DialogDescription>
            Scan with the BoltCard NFC Card Creator app (or any
            BoltCard-compatible tool) to program the NTAG424 keys and lnurlw URL
            onto a fresh card. The link is single-use.
          </DialogDescription>
        </DialogHeader>

        {state === 'used' ? (
          <div className="flex animate-fade flex-col items-center gap-3 py-6 text-center">
            <Lock className="size-6 text-muted-foreground" aria-hidden />
            <p className="text-sm text-muted-foreground">
              This card has already been tapped, so its keys are locked and it
              can&apos;t be re-programmed. Reset it first (Delete → Reset) to
              issue a fresh card.
            </p>
          </div>
        ) : state === 'error' ? (
          <div className="flex animate-fade flex-col items-center gap-3 py-6 text-center">
            <TriangleAlert className="size-6 text-danger" aria-hidden />
            <p className="text-sm text-danger">{errorMsg}</p>
          </div>
        ) : (
          // `min-w-0` lets this grid item shrink to the dialog width — without
          // it the long, unbreakable token URL forces the column to its
          // intrinsic width and the field + QR spill past the modal's edge.
          <div className="flex w-full min-w-0 flex-col items-center gap-4 py-2">
            <div className="rounded-3xl bg-white p-4">
              {state === 'ready' && url ? (
                <QRCodeSVG value={url} size={208} className="animate-fade" />
              ) : (
                <div className="flex size-52 items-center justify-center">
                  <Spinner size={24} className="text-black/50" />
                </div>
              )}
            </div>

            <div className="lw-inset w-full min-w-0 overflow-hidden rounded-xl px-4 py-3">
              <p
                className="truncate font-mono text-xs text-muted-foreground"
                title={url ?? ''}
              >
                {url ?? 'Generating one-time link…'}
              </p>
            </div>
          </div>
        )}

        <DialogFooter className="gap-2 sm:gap-2">
          {state === 'ready' && (
            <Button variant="secondary" onClick={handleCopy} disabled={!url}>
              <Copy />
              Copy URL
            </Button>
          )}
          <Button onClick={() => onOpenChange(false)}>Done</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
