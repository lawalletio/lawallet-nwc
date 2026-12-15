'use client'

import React from 'react'
import dynamic from 'next/dynamic'
import { AdminTopbar } from '@/components/admin/admin-topbar'
import { useIsBelowWidth } from '@/components/ui/use-mobile'
import { Spinner } from '@/components/ui/spinner'

function MapSpinner() {
  return (
    <div className="flex h-full items-center justify-center">
      <Spinner size={24} className="text-muted-foreground" />
    </div>
  )
}

// Split per layout so phones never download xyflow and desktops never
// download the tab view.
const ConnectionMap = dynamic(
  () =>
    import('@/components/admin/connection-map/connection-map').then(
      m => m.ConnectionMap
    ),
  { ssr: false, loading: MapSpinner }
)
const ConnectionMapMobile = dynamic(
  () =>
    import('@/components/admin/connection-map/mobile/connection-map-mobile').then(
      m => m.ConnectionMapMobile
    ),
  { ssr: false, loading: MapSpinner }
)

/**
 * `/admin/connections` — the Connection Map (#235 desktop canvas, #236
 * mobile tabs).
 *
 * Layout is chosen by viewport width, not CSS visibility: below 1024 px
 * (the spec's tablet + phone range) we render the three-tab list view;
 * at 1024 px and up the xyflow desktop canvas. Picking one tree avoids
 * mounting the heavy canvas on phones (and vice-versa) — only the
 * active layout's data hooks + components run.
 *
 * `useIsBelowWidth` is `undefined` until the first client measurement;
 * we hold a neutral spinner during that frame so neither branch flashes
 * before the breakpoint resolves.
 *
 * Height: the page takes what the admin shell has left under its banners
 * (`flex-1`, not a fixed `h-svh`, which pushed the bottom of the canvas and
 * its zoom controls below the fold whenever a banner was showing). The map
 * fills that box absolutely, so it gets a real pixel height however the
 * flex chain above resolved.
 */
export default function ConnectionsPage() {
  const belowLg = useIsBelowWidth(1024)

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <AdminTopbar title="Connection map" />
      <div className="relative min-h-[28rem] flex-1">
        <div className="absolute inset-0">
          {belowLg === undefined ? (
            <MapSpinner />
          ) : belowLg ? (
            <ConnectionMapMobile />
          ) : (
            <ConnectionMap />
          )}
        </div>
      </div>
    </div>
  )
}
