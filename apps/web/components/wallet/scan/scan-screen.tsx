'use client'

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { useRouter } from 'next/navigation'
import type { BrowserMultiFormatReader } from '@zxing/library'
import { AlertCircle, Camera, CameraOff, ExternalLink } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { ScreenHeader } from '@/components/wallet/shared/screen-header'
import {
  parseDestination,
  type ParsedDestination
} from '@/lib/client/nwc/parse-destination'
import {
  parseActivationUrl,
  isSameInstanceHost
} from '@/lib/client/activation-url'
import { looksLikeLnurl, resolveLnurl } from '@/lib/client/lnurl-scan'
import {
  sendActions,
  withdrawActions,
  type ResolvedRecipient
} from '@/lib/client/wallet-flow-store'
import { trackEvent } from '@/lib/analytics/gtag'
import { AnalyticsEvent } from '@/lib/analytics/events'
import { useT } from '@/lib/client/i18n'
import { errorText } from '@/lib/client/i18n/errors'
import { cn } from '@/lib/utils'

/**
 * Auto-opening QR scanner reachable from the home tabbar's center button.
 *
 * Dispatches a scanned payload to the right flow:
 *  - **Card activation URL** (`<host>/wallet/activate/<id>`) — same-instance
 *    codes route in-app (client navigation preserves the wallet session, so an
 *    already-logged-in user gets the activation confirmation instead of a
 *    logged-out "create account" screen); a foreign host surfaces an error with
 *    an "open externally" escape hatch.
 *  - **LNURL** — resolved to pay vs withdraw (a network round-trip), then routed
 *    into the send flow or the withdraw claim flow respectively.
 *  - **Invoice / Lightning address / npub** — parsed and sent into the send flow.
 *
 * Anything unrecognized surfaces a toast and keeps the camera running.
 */
export function ScanScreen() {
  const router = useRouter()
  const t = useT()
  const videoRef = useRef<HTMLVideoElement>(null)
  const readerRef = useRef<BrowserMultiFormatReader | null>(null)
  const cancelledRef = useRef(false)
  // Guards so the per-frame decode callback can't double-fire while an async
  // classification (LNURL fetch) is in flight or after we've committed to a route.
  const handledRef = useRef(false)
  const processingRef = useRef(false)

  const [permission, setPermission] = useState<
    'idle' | 'requesting' | 'granted' | 'denied'
  >('idle')
  const [error, setError] = useState<string | null>(null)
  const [resolving, setResolving] = useState(false)
  const [notice, setNotice] = useState<{ message: string; url: string } | null>(
    null
  )
  // Bumped by "Scan another" to re-run the scanner effect after the notice
  // panel is dismissed and the <video> is back in the tree.
  const [restartKey, setRestartKey] = useState(0)

  const stopScanner = useCallback(() => {
    readerRef.current?.reset()
    readerRef.current = null
  }, [])

  const routeInvoiceOrAddress = useCallback(
    (text: string, destination: ParsedDestination) => {
      const recipient: ResolvedRecipient = { raw: text.trim(), destination }
      sendActions.setRecipient(recipient)
      if (
        destination.kind === 'invoice' &&
        destination.amountSats !== null &&
        destination.amountSats > 0
      ) {
        sendActions.setAmount(destination.amountSats)
        router.replace('/wallet/send/preview')
      } else {
        router.replace('/wallet/send/amount')
      }
    },
    [router]
  )

  const handleResult = useCallback(
    async (text: string) => {
      if (handledRef.current || processingRef.current) return

      // 1. Card activation URL — same-instance routes in-app, foreign warns.
      const activation = parseActivationUrl(text)
      if (activation) {
        handledRef.current = true
        stopScanner()
        if (isSameInstanceHost(activation.host)) {
          trackEvent(AnalyticsEvent.WALLET_SCAN_USED, { kind: 'activation' })
          router.replace(`/wallet/activate/${activation.tokenId}`)
        } else {
          setNotice({
            message: t.scan.foreignCard(activation.host, window.location.host),
            url: text.trim()
          })
        }
        return
      }

      // 2. LNURL — classify pay vs withdraw with a network round-trip.
      if (looksLikeLnurl(text)) {
        processingRef.current = true
        setResolving(true)
        try {
          const resolved = await resolveLnurl(text)
          if (cancelledRef.current) return
          if (resolved?.kind === 'withdraw') {
            handledRef.current = true
            stopScanner()
            trackEvent(AnalyticsEvent.WALLET_SCAN_USED, { kind: 'withdraw' })
            withdrawActions.setParams(resolved.params)
            router.replace('/wallet/withdraw')
            return
          }
          if (resolved?.kind === 'pay') {
            handledRef.current = true
            stopScanner()
            trackEvent(AnalyticsEvent.WALLET_SCAN_USED, { kind: 'lnurl-pay' })
            routeInvoiceOrAddress(text, {
              kind: 'lnurl-pay',
              lnurlpUrl: resolved.lnurlpUrl,
              address: null,
              username: null,
              host: null
            })
            return
          }
        } catch (err) {
          toast.error(errorText(t, err, t.scan.unrecognizedLnurl))
        } finally {
          processingRef.current = false
          setResolving(false)
        }
        return
      }

      // 3. Invoice / Lightning address / npub.
      try {
        const destination = parseDestination(text)
        handledRef.current = true
        stopScanner()
        trackEvent(AnalyticsEvent.WALLET_SCAN_USED, { kind: destination.kind })
        routeInvoiceOrAddress(text, destination)
      } catch (err) {
        toast.error(errorText(t, err, t.scan.unrecognizedQr))
      }
    },
    [router, routeInvoiceOrAddress, stopScanner, t]
  )

  const startScanner = useCallback(async () => {
    setPermission('requesting')
    setError(null)
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment' }
      })
      stream.getTracks().forEach(t => t.stop())
      if (cancelledRef.current) return
      setPermission('granted')

      // Load the (heavy) zxing decoder only now that the scan screen is open,
      // keeping it out of the shared wallet bundle.
      const { BrowserMultiFormatReader } = await import('@zxing/library')
      if (cancelledRef.current) return
      const reader = new BrowserMultiFormatReader()
      readerRef.current = reader
      await reader.decodeFromVideoDevice(
        null,
        videoRef.current!,
        (result, err) => {
          if (cancelledRef.current) return
          if (result) void handleResult(result.getText())
          // Ignore NotFoundException — fires every frame without a match.
          if (err && err.name !== 'NotFoundException') {
            console.warn('[scan]', err)
          }
        }
      )
    } catch (err) {
      if (cancelledRef.current) return
      setPermission('denied')
      setError(err instanceof Error ? err.message : t.scan.cameraUnavailable)
    }
  }, [handleResult, t])

  // Start the camera whenever we're in the scanning view. Skipped while the
  // foreign-domain notice is up (the <video> is unmounted then); "Scan another"
  // clears the notice and bumps `restartKey`, re-running this with the element
  // back in the tree.
  useEffect(() => {
    if (notice) return
    cancelledRef.current = false
    handledRef.current = false
    processingRef.current = false
    startScanner()

    return () => {
      cancelledRef.current = true
      readerRef.current?.reset()
      readerRef.current = null
    }
  }, [notice, restartKey, startScanner])

  // Reset after a foreign-domain warning so the user can scan another code.
  const scanAgain = useCallback(() => {
    setNotice(null)
    setRestartKey(k => k + 1)
  }, [])

  if (notice) {
    return (
      <div className="flex flex-1 flex-col">
        <ScreenHeader
          title={t.scan.title}
          closeStyle
          onBack={() => router.replace('/wallet')}
        />
        <div className="flex flex-1 animate-fade-in flex-col items-center justify-center gap-6 px-6 pb-10 text-center">
          <span className="flex size-16 items-center justify-center rounded-full bg-warning/14 text-warning">
            <AlertCircle className="size-7" />
          </span>
          <div className="flex flex-col items-center gap-2">
            <h2 className="text-2xl font-bold tracking-tight text-foreground">
              {t.scan.differentCommunity}
            </h2>
            <p className="max-w-xs text-[15px] leading-relaxed text-muted-foreground">
              {notice.message}
            </p>
          </div>
          <div className="flex w-full max-w-xs flex-col gap-3">
            <Button
              size="lg"
              onClick={() => window.open(notice.url, '_blank', 'noopener')}
            >
              <ExternalLink />
              {t.scan.openLink}
            </Button>
            <Button variant="secondary" onClick={scanAgain}>
              {t.scan.scanAnother}
            </Button>
          </div>
        </div>
      </div>
    )
  }

  if (permission === 'denied') {
    return (
      <div className="flex flex-1 flex-col">
        <ScreenHeader
          title={t.scan.title}
          closeStyle
          onBack={() => router.replace('/wallet')}
        />
        <div className="flex flex-1 animate-fade-in flex-col items-center justify-center gap-6 px-6 pb-10 text-center">
          <span className="flex size-16 items-center justify-center rounded-full bg-danger/14 text-danger">
            <CameraOff className="size-7" />
          </span>
          <div className="flex flex-col items-center gap-2">
            <h2 className="text-2xl font-bold tracking-tight text-foreground">
              {t.scan.cameraUnavailable}
            </h2>
            <p className="max-w-xs text-[15px] leading-relaxed text-muted-foreground">
              {error}
            </p>
          </div>
          <Button variant="secondary" onClick={() => router.replace('/wallet')}>
            {t.scan.backToWallet}
          </Button>
        </div>
      </div>
    )
  }

  // The camera runs edge to edge; the bar, the viewfinder and the caption sit
  // on it. Black, not Night: this is the camera's surface, not a page.
  return (
    <div className="relative flex flex-1 flex-col overflow-hidden bg-black">
      <video
        ref={videoRef}
        playsInline
        muted
        className="absolute inset-0 size-full object-cover"
      />

      <ScreenHeader
        title={t.scan.title}
        closeStyle
        onBack={() => router.replace('/wallet')}
        className="from-black via-black/60"
      />

      <div className="relative flex flex-1 items-center justify-center px-6">
        <ScannerFrame active={permission === 'granted' && !resolving}>
          {permission !== 'granted' && (
            <div className="flex animate-fade flex-col items-center gap-3 text-center text-muted-foreground">
              <Camera className="size-9" />
              <span className="text-sm">{t.scan.requestingCamera}</span>
            </div>
          )}
          {resolving && (
            <div className="flex animate-fade flex-col items-center gap-3 text-center text-foreground">
              <Spinner size={32} />
              <span className="text-sm font-medium">{t.scan.readingCode}</span>
            </div>
          )}
        </ScannerFrame>
      </div>

      <div className="relative flex flex-col items-center gap-2 bg-linear-to-t from-black via-black/70 to-transparent px-8 pb-[calc(2.5rem+env(safe-area-inset-bottom))] pt-12 text-center">
        <p className="text-2xl font-extrabold tracking-tight text-foreground">
          {t.scan.tagline}
        </p>
        <p className="max-w-xs text-sm leading-relaxed text-muted-foreground">
          {t.scan.hint}
        </p>
      </div>
    </div>
  )
}

const CORNER = 'absolute size-10 border-tone-light'

/**
 * The viewfinder: a square window with a corner bracket at each turn, in the
 * light step of the tone. Everything outside it is dimmed by one static
 * outline (no animation, nothing to repaint); `children` covers the window
 * while the camera is not reading (asking for access, resolving a code).
 */
function ScannerFrame({
  active,
  children
}: {
  active: boolean
  children?: ReactNode
}) {
  return (
    <div
      className={cn(
        'relative flex aspect-square w-full max-w-[280px] items-center justify-center rounded-3xl outline-[100vmax] outline-black/45',
        !active && 'bg-black/60'
      )}
    >
      <div
        aria-hidden
        className={cn(
          'pointer-events-none absolute inset-0 transition-opacity duration-200 ease-out',
          active ? 'opacity-100' : 'opacity-50'
        )}
      >
        <span
          className={cn(
            CORNER,
            'left-0 top-0 rounded-tl-3xl border-l-[3px] border-t-[3px]'
          )}
        />
        <span
          className={cn(
            CORNER,
            'right-0 top-0 rounded-tr-3xl border-r-[3px] border-t-[3px]'
          )}
        />
        <span
          className={cn(
            CORNER,
            'bottom-0 left-0 rounded-bl-3xl border-b-[3px] border-l-[3px]'
          )}
        />
        <span
          className={cn(
            CORNER,
            'bottom-0 right-0 rounded-br-3xl border-b-[3px] border-r-[3px]'
          )}
        />
      </div>
      {children}
    </div>
  )
}
