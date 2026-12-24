'use client'

import { Suspense, lazy, type ComponentProps } from 'react'
import type { QRCodeSVG as QRCodeSVGImpl } from 'qrcode.react'

const LazyQRCodeSVG = lazy(() =>
  import('qrcode.react').then(m => ({ default: m.QRCodeSVG }))
)

/**
 * `QRCodeSVG` from qrcode.react, downloaded when a QR is first drawn. Every
 * QR here sits behind a dialog or an action (an invoice, a pairing link), so
 * no page needs the encoder for its first paint. Until it arrives, an empty
 * box of the same size holds the layout: that needs the `size` prop, which
 * is why this is `lazy` + `Suspense` and not `next/dynamic`, whose `loading`
 * fallback gets no props. The box is not an `<svg>`, so code that looks for
 * the QR's `<svg>` (printing) finds nothing until the real one is there.
 */
export function QRCodeSVG(props: ComponentProps<typeof QRCodeSVGImpl>) {
  return (
    <Suspense
      fallback={<div style={{ width: props.size, height: props.size }} />}
    >
      <LazyQRCodeSVG {...props} />
    </Suspense>
  )
}
