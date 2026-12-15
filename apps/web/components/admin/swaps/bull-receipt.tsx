'use client'

import { useEffect, useState } from 'react'
import { Download, FileText, Share2 } from 'lucide-react'
import { useAuth } from '@/components/admin/auth-context'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'

type Variant = 'full' | 'share'
type Pdf = { key: string; blob: Blob; url: string; filename: string }

const VARIANTS: { id: Variant; label: string }[] = [
  { id: 'full', label: 'Full' },
  { id: 'share', label: 'Shareable' }
]

/**
 * Bull Bitcoin sends no receipt, so LaWallet issues a PDF from the order
 * (`GET /api/wallet/swaps/[id]/receipt`): the full one, or a plain ARS
 * transfer receipt to send the recipient. Fetched with the session token
 * (an <iframe>/<a> can't send it), previewed inline, saved via a blob URL,
 * and shared through the system share sheet where the browser supports files.
 */
export function BullReceipt({
  swapId,
  preview = true,
  className
}: {
  swapId: string
  preview?: boolean
  className?: string
}) {
  const { jwt } = useAuth()
  const [variant, setVariant] = useState<Variant>('full')
  const [pdf, setPdf] = useState<Pdf | null>(null)
  const [failed, setFailed] = useState<{ key: string; message: string } | null>(
    null
  )
  const key = `${swapId}:${variant}`

  useEffect(() => {
    let cancelled = false
    let url: string | null = null
    fetch(
      `/api/wallet/swaps/${encodeURIComponent(swapId)}/receipt?variant=${variant}`,
      { headers: jwt ? { Authorization: `Bearer ${jwt}` } : {} }
    )
      .then(async res => {
        if (!res.ok) {
          const body = await res.json().catch(() => null)
          throw new Error(
            body?.error?.message ?? `Request failed (${res.status})`
          )
        }
        const name = /filename="([^"]+)"/.exec(
          res.headers.get('content-disposition') ?? ''
        )?.[1]
        const blob = await res.blob()
        url = URL.createObjectURL(blob)
        if (cancelled) return URL.revokeObjectURL(url)
        setPdf({
          key: `${swapId}:${variant}`,
          blob,
          url,
          filename: name ?? `comprobante-${swapId}.pdf`
        })
      })
      .catch(err => {
        if (!cancelled) {
          setFailed({
            key: `${swapId}:${variant}`,
            message: err instanceof Error ? err.message : 'Error'
          })
        }
      })
    return () => {
      cancelled = true
      if (url) URL.revokeObjectURL(url)
    }
  }, [swapId, variant, jwt])

  const ready = pdf?.key === key ? pdf : null
  const error = failed?.key === key ? failed.message : null
  const file = ready
    ? new File([ready.blob], ready.filename, { type: 'application/pdf' })
    : null
  const canShare =
    !!file &&
    typeof navigator !== 'undefined' &&
    !!navigator.canShare?.({ files: [file] })

  return (
    <figure className={cn('flex flex-col gap-3', className)}>
      <figcaption className="flex flex-wrap items-center justify-between gap-3 text-sm font-semibold">
        <span className="inline-flex items-center gap-2">
          <FileText className="size-4 text-muted-foreground" aria-hidden />
          Transfer receipt (PDF)
        </span>
        <div className="flex flex-wrap items-center gap-2">
          <div
            role="radiogroup"
            aria-label="Receipt version"
            className="inline-flex gap-0.5 rounded-pill bg-white/5 p-[3px] text-[13px] inset-ring inset-ring-white/10"
          >
            {VARIANTS.map(v => (
              <button
                key={v.id}
                type="button"
                role="radio"
                aria-checked={variant === v.id}
                onClick={() => setVariant(v.id)}
                className={cn(
                  'relative h-7 rounded-pill px-3 font-semibold transition-colors before:absolute before:inset-x-0 before:-inset-y-2',
                  variant === v.id
                    ? 'bg-primary/24 text-foreground inset-ring inset-ring-primary/50'
                    : 'text-muted-foreground hover:text-foreground'
                )}
              >
                {v.label}
              </button>
            ))}
          </div>
          {canShare && (
            <Button
              size="sm"
              variant="secondary"
              onClick={() =>
                navigator
                  .share({
                    files: [file!],
                    title: 'Comprobante de transferencia'
                  })
                  .catch(() => {})
              }
            >
              <Share2 /> Share
            </Button>
          )}
          {ready && (
            <Button asChild size="sm" variant="secondary">
              <a href={ready.url} download={ready.filename}>
                <Download /> Download
              </a>
            </Button>
          )}
        </div>
      </figcaption>
      {error ? (
        <p className="rounded-xl border border-dashed border-input px-4 py-3 text-xs text-muted-foreground">
          Couldn’t generate the receipt: {error}
        </p>
      ) : !ready ? (
        <Skeleton
          className={preview ? 'h-80 w-full rounded-2xl' : 'h-9 w-full'}
        />
      ) : (
        preview && (
          <iframe
            key={ready.url}
            src={`${ready.url}#toolbar=0&navpanes=0&view=FitH`}
            title="Bull Bitcoin transfer receipt"
            className="h-[28rem] w-full animate-fade rounded-2xl border border-border bg-white"
          />
        )
      )}
      <p className="text-xs leading-relaxed text-subtle">
        {variant === 'share'
          ? 'Pesos only — no sats or Lightning details. Safe to send to the recipient.'
          : 'Issued by LaWallet from the Bull Bitcoin order, with its order id for verification.'}
      </p>
    </figure>
  )
}
