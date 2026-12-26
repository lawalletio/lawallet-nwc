import { NavTabbar } from '@/components/wallet/shared/nav-tabbar'

// A static block; the whole skeleton breathes as one (a single loop).
const BONE = 'bg-white/8'

/**
 * Route-level fallback for the activity list. Mirrors `ActivityScreen`: the
 * back bar with its centred title, the filter pill, then day groups of rows.
 */
export default function ActivityLoading() {
  return (
    <div className="flex flex-1 flex-col">
      <div className="flex flex-1 animate-pulse flex-col" aria-hidden>
        <div className="relative flex h-14 shrink-0 items-center px-2">
          <div className="flex size-[46px] items-center justify-center">
            <div className={`size-6 rounded-full ${BONE}`} />
          </div>
          <div
            className={`absolute left-1/2 h-4 w-20 -translate-x-1/2 rounded-md ${BONE}`}
          />
        </div>

        <div className="flex flex-col gap-6 px-4 pt-2">
          <div className={`h-11 w-40 rounded-pill ${BONE}`} />

          {[4, 3].map((rows, g) => (
            <div key={g} className="flex flex-col gap-2">
              <div className={`mx-2 h-3 w-16 rounded-md ${BONE}`} />
              <div className="-mx-1 flex flex-col gap-0.5">
                {Array.from({ length: rows }).map((_, i) => (
                  <div key={i} className="flex items-center gap-3 px-3 py-2.5">
                    <div className={`size-10 shrink-0 rounded-full ${BONE}`} />
                    <div className="flex flex-1 flex-col gap-2">
                      <div className={`h-3.5 w-36 rounded-md ${BONE}`} />
                      <div className={`h-3 w-16 rounded-md ${BONE}`} />
                    </div>
                    <div className={`h-3.5 w-16 rounded-md ${BONE}`} />
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      </div>

      <NavTabbar />
    </div>
  )
}
