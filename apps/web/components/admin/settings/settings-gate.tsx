'use client'

import type { ReactNode } from 'react'
import { EndpointError } from '@/components/admin/endpoint-error'
import { Spinner } from '@/components/ui/spinner'
import { useSettings } from '@/lib/client/hooks/use-settings'

/**
 * Holds the settings tabs back until the stored settings have been read. The
 * tabs save on their own and fill what they do not know with defaults, so a
 * form shown without the stored values would write those defaults over them.
 */
export function SettingsGate({ children }: { children: ReactNode }) {
  const { data, loading, error, refetch } = useSettings()

  // GET /api/settings answers a caller it cannot recognise with the public
  // fields only; `listener_enabled` is in every full answer and in no other.
  if (data?.listener_enabled !== undefined) return children

  if (loading) {
    return (
      <div className="flex items-center justify-center py-24">
        <Spinner size={24} />
      </div>
    )
  }

  return (
    <div className="mx-auto w-full max-w-[1024px] px-4 pt-6 sm:px-6 sm:pt-8">
      <EndpointError
        error={error ?? new Error('The server did not send the full settings.')}
        label="Could not read the settings"
        onRetry={() => void refetch()}
      />
    </div>
  )
}
