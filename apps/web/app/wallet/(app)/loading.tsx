'use client'

import { NavTabbar } from '@/components/wallet/shared/nav-tabbar'
import { useT } from '@/lib/client/i18n'

// A static block; the whole skeleton breathes as one (a single loop).
const BONE = 'bg-white/8'

/**
 * Route-level fallback for the wallet home. Mirrors `HomeScreen`'s layout
 * (header → address pill → balance → currency chips → activity, over the
 * Receive · scan · Send bar) so the transition paints structure instead of a
 * spinner, and the bar is already in place when the screen lands.
 */
export default function HomeLoading() {
  const t = useT()
  return (
    <div className="flex flex-1 flex-col">
      <div className="flex flex-1 animate-pulse flex-col" aria-hidden>
        {/* Header: avatar · logotype · two icon buttons */}
        <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-2 px-4 pt-3">
          <div className={`size-11 rounded-full ${BONE}`} />
          <div className={`h-6 w-28 rounded-md ${BONE}`} />
          <div className="flex h-[46px] items-center gap-[22px] justify-self-end pr-[11px]">
            <div className={`size-6 rounded-full ${BONE}`} />
            <div className={`size-6 rounded-full ${BONE}`} />
          </div>
        </div>

        {/* Address pill */}
        <div className={`mx-auto mt-5 h-[52px] w-56 rounded-pill ${BONE}`} />

        {/* Balance, its second line, the currency chips */}
        <div className="flex flex-col items-center px-4 pt-10">
          <div className="flex min-h-[72px] items-center">
            <div className={`h-14 w-52 rounded-2xl ${BONE}`} />
          </div>
          <div className="mt-2 flex min-h-7 items-center">
            <div className={`h-4 w-24 rounded-md ${BONE}`} />
          </div>
          <div className={`mt-5 h-11 w-48 rounded-pill ${BONE}`} />
        </div>

        {/* Activity */}
        <div className="flex flex-col gap-2 px-4 pt-8">
          <div className="flex min-h-11 items-center justify-between pl-2">
            <div className={`h-3 w-20 rounded-md ${BONE}`} />
            <div className={`h-3 w-14 rounded-md ${BONE}`} />
          </div>
          <div className="-mx-1 flex flex-col">
            {Array.from({ length: 4 }).map((_, i) => (
              <div key={i} className="flex items-center gap-3 px-3 py-2.5">
                <div className={`size-10 shrink-0 rounded-full ${BONE}`} />
                <div className="flex flex-1 flex-col gap-2">
                  <div className={`h-3.5 w-32 rounded-md ${BONE}`} />
                  <div className={`h-3 w-16 rounded-md ${BONE}`} />
                </div>
                <div className={`h-3.5 w-16 rounded-md ${BONE}`} />
              </div>
            ))}
          </div>
        </div>
      </div>

      <NavTabbar
        homeActions={{
          receive: {
            href: '/wallet/receive',
            label: t.home.receive,
            disabled: true
          },
          send: { href: '/wallet/send', label: t.home.send, disabled: true }
        }}
      />
    </div>
  )
}
