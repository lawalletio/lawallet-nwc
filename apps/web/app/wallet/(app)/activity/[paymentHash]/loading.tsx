// A static block; the whole skeleton breathes as one (a single loop).
const BONE = 'bg-white/8'

/**
 * Route-level fallback for a single transaction receipt. Mirrors the receipt:
 * the back bar, then the card with its status mark, title, amount and rows.
 */
export default function ActivityDetailLoading() {
  return (
    <div className="flex flex-1 animate-pulse flex-col" aria-hidden>
      <div className="flex h-14 shrink-0 items-center px-2">
        <div className="flex size-[46px] items-center justify-center">
          <div className={`size-6 rounded-full ${BONE}`} />
        </div>
      </div>

      <div className="px-4 pt-4">
        <div className="lw-card overflow-hidden rounded-3xl">
          <div className="flex flex-col items-center gap-6 px-6 pb-7 pt-8">
            <div className="flex flex-col items-center gap-3">
              <div className={`size-14 rounded-full ${BONE}`} />
              <div className={`h-4 w-36 rounded-md ${BONE}`} />
            </div>
            <div className="flex flex-col items-center gap-3">
              <div className={`h-11 w-44 rounded-xl ${BONE}`} />
              <div className={`h-4 w-24 rounded-md ${BONE}`} />
            </div>
          </div>
          <div className="flex flex-col gap-5 border-t border-white/8 px-6 py-5">
            {['w-24', 'w-32', 'w-20'].map((width, i) => (
              <div key={i} className="flex items-center justify-between gap-4">
                <div className={`h-3.5 w-16 rounded-md ${BONE}`} />
                <div className={`h-3.5 rounded-md ${width} ${BONE}`} />
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  )
}
