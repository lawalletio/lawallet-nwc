'use client'

import React from 'react'
import { useRouter } from 'next/navigation'
import { useAuth } from '@/components/admin/auth-context'
import { WalletLoadingScreen } from '@/components/wallet/wallet-loading-screen'
import { OfflineBadge } from '@/components/wallet/shared/offline-badge'
import { useFirstLoadProgress } from '@/components/pwa/first-load-progress'
import { readJwtPayload } from '@/lib/client/jwt-expiry'
import { resetAllFlows } from '@/lib/client/wallet-flow-store'
import { useSyncCurrencyPrefs } from '@/lib/client/hooks/use-sync-currency-prefs'

/**
 * A key that changes when another account takes over the open page, which
 * happens when it signed in from another tab. One account can show another of
 * its pubkeys, and its user id is its pubkey until the account exists, so it
 * takes both to change.
 */
function useAccountKey(): string | null {
  const { jwt, pubkey } = useAuth()
  const user = (jwt && readJwtPayload(jwt)?.userId) || pubkey
  const [seen, setSeen] = React.useState({ key: pubkey, pubkey, user })
  if (seen.pubkey === pubkey && seen.user === user) return seen.key
  const same = seen.pubkey === pubkey || seen.user === user
  const key = same ? seen.key : pubkey
  setSeen({ key, pubkey, user })
  return key
}

/**
 * Authenticated wrapper for `/wallet/(app)/*` routes.
 *
 * - Redirects unauthenticated users to `/wallet/login` (not the marketing
 *   landing — wallet users shouldn't see the marketing hero mid-logout).
 * - Renders a branded loading screen while auth hydrates so children never
 *   mount with `pubkey === null`.
 * - Paints the tone as light (`lw-backdrop`) on Night and provides a
 *   mobile-first centered column. Per-screen chrome (headers,
 *   tabbar) is composed inside the children from `components/wallet/shared/*`
 *   so flow screens (send/receive steps) can opt out of the tabbar.
 * - Starts the screen again when another account takes over the open page: a
 *   half-filled form, its order and its recipient belong to one account.
 */
export function WalletShell({ children }: { children: React.ReactNode }) {
  const { status } = useAuth()
  const router = useRouter()
  const { report } = useFirstLoadProgress()
  useSyncCurrencyPrefs()

  const account = useAccountKey()
  const shown = React.useRef(account)
  React.useLayoutEffect(() => {
    // The send and receive flows live outside the tree.
    if (shown.current && shown.current !== account) resetAllFlows()
    shown.current = account
  }, [account])

  React.useEffect(() => {
    if (status === 'unauthenticated') router.replace('/wallet/landing')
    if (status === 'authenticated') report('auth')
  }, [status, router, report])

  if (status !== 'authenticated') {
    return <WalletLoadingScreen />
  }

  return (
    // The page's light: sized to the phone-width column, not the monitor, and
    // painted once on a fixed layer, so scrolling never repaints it.
    <div className="lw-backdrop flex min-h-0 flex-1 flex-col [--lw-backdrop-w:min(100vw,28rem)] before:animate-fade before:[animation-duration:var(--lw-duration-slow)] sm:[--lw-tone-pool-x:calc(50%+14rem)]">
      <div className="mx-auto flex min-h-0 w-full max-w-md flex-1 flex-col">
        <OfflineBadge />
        <React.Fragment key={account}>{children}</React.Fragment>
      </div>
    </div>
  )
}
