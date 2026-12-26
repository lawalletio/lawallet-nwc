'use client'

import { use } from 'react'
import { Puzzle } from 'lucide-react'
import { EndpointError } from '@/components/admin/endpoint-error'
import { Spinner } from '@/components/ui/spinner'
import { getPluginClient } from '@/plugins/client'
import { usePlugins } from '@/lib/client/hooks/use-plugins'

/**
 * Core page host for plugin UI: /admin/plugins/<id> renders the plugin's
 * registered Page component — plugins get a full admin page without adding
 * any route files to core. Disabled or unknown plugins show a fallback.
 */
export default function PluginPage({
  params
}: {
  params: Promise<{ plugin: string }>
}) {
  const { plugin: pluginId } = use(params)
  const { data, loading, error, refetch } = usePlugins()

  const client = getPluginClient(pluginId)
  const state = data?.plugins.find(p => p.id === pluginId)

  if (loading && !data) {
    return (
      <div
        role="status"
        className="flex items-center justify-center gap-3 py-24 text-sm text-muted-foreground"
      >
        <Spinner size={16} />
        Loading…
      </div>
    )
  }

  if (error && !data) {
    return (
      <div className="px-4 py-6 sm:px-6">
        <EndpointError
          error={error}
          label="Could not load the plugin"
          onRetry={() => void refetch()}
          className="max-w-3xl"
        />
      </div>
    )
  }

  if (!client?.Page || !state?.enabled) {
    return (
      <div className="px-4 py-6 sm:px-6">
        <div className="flex max-w-3xl animate-fade flex-col items-center gap-4 rounded-3xl border border-dashed border-white/20 px-6 py-16 text-center">
          <span className="grid size-12 place-items-center rounded-full bg-white/8 text-muted-foreground">
            <Puzzle aria-hidden className="size-5" />
          </span>
          <p className="text-sm leading-relaxed text-muted-foreground">
            Plugin “{pluginId}” is not enabled.
          </p>
        </div>
      </div>
    )
  }

  const Page = client.Page
  return <Page />
}
