'use client'

import { useState, type ReactNode } from 'react'
import dynamic from 'next/dynamic'
import { Copy, Check, Share2 } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { useT } from '@/lib/client/i18n'
import { cn } from '@/lib/utils'
import { copyText } from '@/components/ui/copy-text'
import { useTimeout } from '@/lib/client/hooks/use-timeout'

// The QR renderer (qrcode.react) is code-split so it never lands in the shared
// wallet bundle — it downloads only when a QR is actually shown. `ssr: false`
// because it renders client-only anyway.
const QrCodeLazy = dynamic(() => import('./qr-code-lazy'), {
  ssr: false,
  // On the white tile, so the placeholder is ink rather than glass.
  loading: () => <Skeleton className="size-full rounded-md bg-black/8" />
})

interface QrDisplayProps {
  value: string
  /** Short label shown below the QR (truncated address, invoice preview, …). */
  caption?: string
  /** When true, upper-cases the payload for denser QR rendering (bolt11-safe). */
  uppercasePayload?: boolean
  className?: string
  size?: number
  /**
   * Optional avatar / logo overlaid in the center of the QR. When set we
   * automatically bump error correction to level H (≤30% loss budget) and
   * `excavate` the modules behind the image so the QR stays scannable. Keep
   * the image small relative to `size` — the default of ~22% diameter is
   * conservative.
   */
  centerImage?: string
  /** Side length in px for the centered image. Defaults to ~22% of `size`. */
  centerImageSize?: number
  /** Drawn over the QR, for example a live payment credit. */
  overlay?: ReactNode
}

export function QrDisplay({
  value,
  caption,
  uppercasePayload = false,
  className,
  size = 240,
  centerImage,
  centerImageSize,
  overlay
}: QrDisplayProps) {
  const t = useT()
  const [copied, setCopied] = useState(false)
  const resetLater = useTimeout()
  const encoded = uppercasePayload ? value.toUpperCase() : value
  const overlaySize = centerImageSize ?? Math.round(size * 0.22)
  const imageSettings = centerImage
    ? {
        src: centerImage,
        height: overlaySize,
        width: overlaySize,
        excavate: true
      }
    : undefined

  async function copy() {
    if (await copyText(value)) {
      setCopied(true)
      toast.success(t.common.copied)
      resetLater(() => setCopied(false), 1500)
    } else {
      toast.error(t.shared.qr.copyFailed)
    }
  }

  async function share() {
    if (typeof navigator === 'undefined' || !navigator.share) {
      await copy()
      return
    }
    try {
      await navigator.share({ text: value })
    } catch {
      // user dismissed
    }
  }

  const canShare = typeof navigator !== 'undefined' && 'share' in navigator

  return (
    <div className={cn('flex flex-col items-center gap-5', className)}>
      {/* The kit's QR tile: white, 16px of quiet zone, no shadow. It arrives
      once, on the pop curve. */}
      <div className="relative animate-pop rounded-3xl bg-white p-4">
        <div style={{ width: size, height: size }}>
          <QrCodeLazy
            value={encoded}
            size={size}
            level={centerImage ? 'H' : 'M'}
            imageSettings={imageSettings}
          />
        </div>
        {overlay}
        {centerImage && (
          <div
            aria-hidden
            className="pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 overflow-hidden rounded-full border-[3px] border-white bg-white"
            style={{ width: overlaySize, height: overlaySize }}
          >
            <img
              src={centerImage}
              alt=""
              width={overlaySize}
              height={overlaySize}
              className="size-full object-cover"
            />
          </div>
        )}
      </div>

      {caption && (
        <p className="break-all px-4 text-center font-mono text-sm text-muted-foreground">
          {caption}
        </p>
      )}

      <div className="flex w-full gap-2">
        <Button
          type="button"
          variant="secondary"
          onClick={copy}
          className="flex-1"
        >
          {copied ? <Check className="text-success" /> : <Copy />}
          {copied ? t.common.copied : t.common.copy}
        </Button>
        {canShare && (
          <Button
            type="button"
            variant="secondary"
            onClick={share}
            className="flex-1"
          >
            <Share2 />
            {t.common.share}
          </Button>
        )}
      </div>
    </div>
  )
}
