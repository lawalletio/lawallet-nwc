'use client'

import React, { useEffect, useState } from 'react'
import {
  ChevronLeft,
  Copy,
  Eraser,
  Eye,
  ShieldAlert,
  Trash2
} from 'lucide-react'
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
import { copyText } from '@/components/ui/copy-text'

type WipeData = {
  k0: string
  k1: string
  k2: string
  k3: string
  k4: string
  uid: string
}

/**
 * Two-step reset-and-remove dialog.
 *
 * Step 1 (reset) renders a BoltCard-spec QR pointing at this card's `/wipe`
 * endpoint with a single-use token (minted on open, like the programming QR
 * in `boltcard-qr-dialog.tsx`). The BoltCard NFC Card Creator app scans it, fetches the
 * `{ action: 'wipe', k0..k4, uid }` payload, and resets the NTAG424 to factory
 * defaults so the card can be reused. The keys are NOT loaded up-front (they
 * never travel in the normal card responses any more) — the operator can
 * "Reveal reset keys" to fetch them for manual entry.
 *
 * **Fetching the keys (scanning the QR *or* revealing them) unpairs the card
 * from its user** — exporting a card's secrets means it can no longer be tied
 * to anyone. That happens server-side in `GET /api/cards/[id]/wipe`.
 *
 * Step 2 (confirm) is the deliberate, destructive removal: a separate
 * "Confirm removal" button deletes the DB record. Reset the physical card
 * first — once deleted, the reset payload is gone.
 *
 * The QR URL is absolute (the instance's API URL, built server-side) so the
 * phone app can reach the server from outside the admin's browser.
 */
export function CardWipeDialog({
  cardId,
  uid,
  open,
  onOpenChange,
  onConfirmDelete,
  deleting
}: {
  cardId: string
  uid: string
  open: boolean
  onOpenChange: (open: boolean) => void
  onConfirmDelete: () => void
  deleting: boolean
}) {
  const { apiClient } = useAuth()
  const [url, setUrl] = useState('')
  const [step, setStep] = useState<'reset' | 'confirm'>('reset')
  const [wipeData, setWipeData] = useState<WipeData | null>(null)
  const [revealing, setRevealing] = useState(false)

  // Mint a fresh single-use reset link every time the dialog opens; the
  // server replaces the outstanding token, so an old QR stops working.
  useEffect(() => {
    if (!open) return
    let cancelled = false
    apiClient
      .post<{ url: string }>(
        `/api/cards/${cardId}/write-token?purpose=wipe`,
        {}
      )
      .then(res => {
        if (!cancelled) setUrl(res.url)
      })
      .catch(err => {
        if (cancelled) return
        toast.error(
          err instanceof Error
            ? err.message
            : 'Could not generate the reset link'
        )
      })
    return () => {
      cancelled = true
    }
  }, [open, cardId, apiClient])

  function handleOpenChange(next: boolean) {
    // Restart at the reset step and drop any revealed keys (and the spent
    // reset link) when reopened.
    if (!next) {
      setStep('reset')
      setWipeData(null)
      setUrl('')
    }
    onOpenChange(next)
  }

  async function copy(text: string, label: string) {
    if (await copyText(text)) {
      toast.success(`${label} copied`)
    } else {
      toast.error('Could not copy')
    }
  }

  // Fetch the reset payload for manual entry. This call unpairs the card
  // server-side (it exports the keys), same as the phone app scanning the QR.
  // It goes out with the admin's own credentials, so the QR's token survives.
  async function revealKeys() {
    setRevealing(true)
    try {
      setWipeData(await apiClient.get<WipeData>(`/api/cards/${cardId}/wipe`))
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : 'Failed to load reset keys'
      )
    } finally {
      setRevealing(false)
    }
  }

  const keyJson = wipeData
    ? JSON.stringify(
        {
          action: 'wipe',
          k0: wipeData.k0,
          k1: wipeData.k1,
          k2: wipeData.k2,
          k3: wipeData.k3,
          k4: wipeData.k4,
          uid: wipeData.uid,
          version: 1
        },
        null,
        2
      )
    : ''

  const keyRows: [string, string][] = wipeData
    ? [
        ['UID', wipeData.uid],
        ['K0', wipeData.k0],
        ['K1', wipeData.k1],
        ['K2', wipeData.k2],
        ['K3', wipeData.k3],
        ['K4', wipeData.k4]
      ]
    : []

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="flex max-h-[90dvh] flex-col gap-0 sm:max-w-[440px]">
        {step === 'reset' ? (
          <>
            <DialogHeader className="items-center text-center">
              <div className="mb-3 flex size-12 items-center justify-center rounded-full bg-primary/12 text-tone-light">
                <Eraser className="size-5" aria-hidden />
              </div>
              <DialogTitle>Reset the card</DialogTitle>
              <DialogDescription>
                Scan with the BoltCard NFC Card Creator app (or any
                BoltCard-compatible tool) to reset the NTAG424 keys to factory
                defaults so the card can be reused. Scanning the QR or revealing
                the keys{' '}
                <strong className="font-semibold text-foreground">
                  unpairs the card from its user
                </strong>
                .
              </DialogDescription>
            </DialogHeader>

            {/* `shrink-0` on each child: without it the flex column shrinks
                items below their natural size on short viewports (clipping the
                URL text vertically) instead of letting this area scroll. */}
            <div className="flex min-h-0 flex-1 flex-col items-center gap-4 overflow-y-auto py-3">
              <div className="shrink-0 rounded-3xl bg-white p-4">
                {url ? (
                  <QRCodeSVG value={url} size={208} />
                ) : (
                  <div className="size-52 rounded-xl bg-black/5" />
                )}
              </div>

              <div className="lw-inset w-full shrink-0 overflow-hidden rounded-xl px-4 py-3">
                <p
                  className="truncate font-mono text-xs text-muted-foreground"
                  title={url}
                >
                  {url || '…'}
                </p>
              </div>

              {/* Keys are revealed on demand (the fetch unpairs the card). */}
              {wipeData ? (
                <div className="lw-inset w-full shrink-0 animate-fade overflow-hidden rounded-2xl">
                  <div className="flex items-center justify-between border-b py-1.5 pl-4 pr-1.5">
                    <span className="lw-label">NTAG424 keys</span>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => copy(keyJson, 'Keys')}
                    >
                      <Copy />
                      Copy JSON
                    </Button>
                  </div>
                  <div className="flex flex-col divide-y divide-border">
                    {keyRows.map(([label, value]) => (
                      <div key={label} className="flex items-center gap-2 pl-4">
                        <span className="w-9 shrink-0 font-mono text-xs font-medium text-subtle">
                          {label}
                        </span>
                        <code
                          className="flex-1 truncate font-mono text-xs"
                          title={value}
                        >
                          {value}
                        </code>
                        <button
                          type="button"
                          onClick={() => copy(value, label)}
                          className="flex size-11 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-white/8 hover:text-foreground"
                          aria-label={`Copy ${label}`}
                        >
                          <Copy className="size-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              ) : (
                <Button
                  variant="secondary"
                  className="w-full shrink-0"
                  onClick={revealKeys}
                  disabled={revealing}
                >
                  {revealing ? <Spinner size={16} /> : <Eye />}
                  Reveal reset keys (unpairs the card)
                </Button>
              )}
            </div>

            <DialogFooter className="gap-2 border-t pt-4 sm:gap-2">
              <Button
                variant="outline"
                onClick={() => handleOpenChange(false)}
                disabled={deleting}
              >
                Cancel
              </Button>
              <Button onClick={() => setStep('confirm')}>Continue</Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <DialogHeader className="items-center text-center">
              <div className="mb-3 flex size-12 items-center justify-center rounded-full bg-danger/14 text-danger">
                <ShieldAlert className="size-5" aria-hidden />
              </div>
              <DialogTitle>Remove this card?</DialogTitle>
              <DialogDescription>
                This permanently removes the card and its NTAG424 keys from the
                system. This cannot be undone — make sure you reset the physical
                card first, as the keys can no longer be retrieved afterwards.
              </DialogDescription>
            </DialogHeader>

            <div className="py-4">
              <div className="lw-inset flex flex-col items-center gap-2 rounded-xl px-4 py-3.5 text-center">
                <span className="lw-label">Card UID</span>
                <p className="font-mono text-sm">{uid}</p>
              </div>
            </div>

            <DialogFooter className="gap-2 border-t pt-4 sm:gap-2">
              <Button
                variant="outline"
                onClick={() => setStep('reset')}
                disabled={deleting}
              >
                <ChevronLeft />
                Back
              </Button>
              <Button
                variant="destructive"
                onClick={onConfirmDelete}
                disabled={deleting}
              >
                {deleting ? <Spinner size={16} /> : <Trash2 />}
                Confirm removal
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
