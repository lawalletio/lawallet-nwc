import { NavTabbar } from '@/components/wallet/shared/nav-tabbar'

// A static block; the whole skeleton breathes as one (a single loop).
const BONE = 'bg-white/8'

// Mirrors `SettingsScreen`: the back bar, the heavy title, then the Account /
// Preferences / Support groups of 4, 3 and 2 rows, so the real screen swaps in
// without a jump.
const GROUPS = [
  { label: 'w-20', rows: ['w-16', 'w-24', 'w-20', 'w-32'] },
  { label: 'w-28', rows: ['w-24', 'w-28', 'w-32'] },
  { label: 'w-16', rows: ['w-28', 'w-28'] }
]

/** Route-level fallback for the wallet settings screen. */
export default function SettingsLoading() {
  return (
    <div className="flex flex-1 flex-col">
      <div className="flex flex-1 animate-pulse flex-col" aria-hidden>
        <div className="flex h-16 shrink-0 items-center px-4">
          <div className={`h-[46px] w-24 rounded-pill ${BONE}`} />
        </div>
        <div className="px-5 pb-2 pt-2">
          <div className={`h-9 w-40 rounded-md ${BONE}`} />
        </div>

        <div className="flex flex-col gap-7 px-4 pt-4">
          {GROUPS.map((group, g) => (
            <div key={g} className="flex flex-col gap-3">
              <div className={`mx-2 h-3 rounded-md ${group.label} ${BONE}`} />
              <div className="lw-card flex flex-col divide-y divide-white/8 overflow-hidden rounded-3xl">
                {group.rows.map((width, i) => (
                  <div
                    key={i}
                    className="flex min-h-16 items-center gap-3 px-4 py-2.5"
                  >
                    <div className={`size-10 shrink-0 rounded-full ${BONE}`} />
                    <div className={`h-4 rounded-md ${width} ${BONE}`} />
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
