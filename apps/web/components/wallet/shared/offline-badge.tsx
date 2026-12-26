'use client'

import { useSyncExternalStore } from 'react'
import { WifiOff } from 'lucide-react'
import {
  isApiReachable,
  subscribeApiReachability
} from '@/lib/client/api-reachability'
import { Badge } from '@/components/ui/badge'
import { useT } from '@/lib/client/i18n'

/**
 * Small "offline mode" pill shown while the API is unreachable, i.e. the
 * wallet is rendering its last-known cached data. The live region stays
 * mounted so screen readers announce the change.
 */
export function OfflineBadge() {
  const t = useT()
  const reachable = useSyncExternalStore(
    subscribeApiReachability,
    isApiReachable,
    () => true
  )

  return (
    <div role="status" aria-live="polite">
      {!reachable && (
        <div className="flex animate-drop justify-center pt-2">
          <Badge variant="warning">
            <WifiOff className="size-3" aria-hidden />
            {t.shared.offlineMode}
          </Badge>
        </div>
      )}
    </div>
  )
}
