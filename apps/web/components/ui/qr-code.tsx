'use client'

import {
  Component,
  Suspense,
  lazy,
  useState,
  type ComponentProps,
  type ReactNode
} from 'react'
import { RefreshCw } from 'lucide-react'
import type { QRCodeSVG as QRCodeSVGImpl } from 'qrcode.react'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { useT } from '@/lib/client/i18n'

type QRCodeSVGProps = ComponentProps<typeof QRCodeSVGImpl>

// `lazy` remembers a failed import for good, so every retry needs a `lazy`
// of its own. The latest one is shared: a QR mounted after a successful
// retry does not start from the failed one.
const loadQRCodeSVG = () =>
  lazy(() => import('qrcode.react').then(m => ({ default: m.QRCodeSVG })))
let latestQRCodeSVG = loadQRCodeSVG()

class QRCodeBoundary extends Component<
  { fallback: (reset: () => void) => ReactNode; children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  reset = () => this.setState({ failed: false })

  render() {
    return this.state.failed
      ? this.props.fallback(this.reset)
      : this.props.children
  }
}

// Both placeholders are the QR's own size, on the white every QR is drawn
// on, so nothing around them moves.

function QRCodeLoading({ size }: Pick<QRCodeSVGProps, 'size'>) {
  const t = useT()
  return (
    <div
      role="status"
      aria-label={t.common.loading}
      className="flex items-center justify-center bg-white"
      style={{ width: size, height: size }}
    >
      <Spinner className="text-black/50" />
    </div>
  )
}

function QRCodeUnavailable({
  value,
  size,
  onRetry
}: Pick<QRCodeSVGProps, 'value' | 'size'> & { onRetry: () => void }) {
  const t = useT()
  return (
    <div
      className="flex flex-col items-center gap-2 bg-white text-black"
      style={{ width: size, height: size }}
    >
      {/* What the QR encodes, so the invoice or link can still be copied. */}
      <p className="min-h-0 w-full flex-1 select-all overflow-y-auto break-all font-mono text-xs">
        {Array.isArray(value) ? value.join('') : value}
      </p>
      <Button
        type="button"
        size="sm"
        className="shrink-0"
        onClick={e => {
          // Some QRs sit inside a link to the same payload.
          e.preventDefault()
          onRetry()
        }}
      >
        <RefreshCw />
        {t.common.retry}
      </Button>
    </div>
  )
}

/**
 * `QRCodeSVG` from qrcode.react, downloaded when a QR is first drawn. Every
 * QR here sits behind a dialog or an action (an invoice, a pairing link), so
 * no page needs the encoder for its first paint. Until it arrives, a spinner
 * in a box of the same size holds the layout: that needs the `size` prop,
 * which is why this is `lazy` + `Suspense` and not `next/dynamic`, whose
 * `loading` fallback gets no props.
 *
 * If the encoder cannot be loaded (or drawn), the error stops here instead of
 * taking the screen down with it: the payload is shown as text, with a retry.
 *
 * `ref` reaches the real `<svg>` only: it is null while loading and in the
 * fallback, so code that needs the drawn QR (printing) should hold a ref
 * rather than look for an `<svg>`, which the spinner and icons also are.
 */
export function QRCodeSVG(props: QRCodeSVGProps) {
  const [LazyQRCodeSVG, setLazyQRCodeSVG] = useState(() => latestQRCodeSVG)
  return (
    <QRCodeBoundary
      fallback={reset => (
        <QRCodeUnavailable
          value={props.value}
          size={props.size}
          onRetry={() => {
            latestQRCodeSVG = loadQRCodeSVG()
            setLazyQRCodeSVG(() => latestQRCodeSVG)
            reset()
          }}
        />
      )}
    >
      <Suspense fallback={<QRCodeLoading size={props.size} />}>
        <LazyQRCodeSVG {...props} />
      </Suspense>
    </QRCodeBoundary>
  )
}
