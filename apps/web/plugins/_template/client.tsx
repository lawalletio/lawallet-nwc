'use client'

import { Puzzle } from 'lucide-react'
import type { LawalletPluginClient } from '../_runtime/client-registry'

function __PLUGIN_CAMEL__Page() {
  return (
    // The admin page pattern (apps/web/DESIGN.md): a mono eyebrow, a heavy
    // title, a muted lead, then `lw-card` sections. Colours, radii and motion
    // come from the tokens: never hard-code them.
    <div className="flex flex-col gap-6 px-4 py-6 sm:px-6">
      <header className="flex flex-col gap-2">
        <p className="lw-label lw-label-slashes">Plugin</p>
        <h1 className="text-[28px] font-extrabold leading-tight tracking-[-0.03em]">
          __PLUGIN_NAME__
        </h1>
        <p className="max-w-prose text-[15px] leading-relaxed text-muted-foreground">
          Build your plugin UI here. Data comes from your plugin routes at
          /api/plugins/__PLUGIN_ID__/… via the authenticated apiClient
          (useAuth().apiClient).
        </p>
      </header>
    </div>
  )
}

export const __PLUGIN_CAMEL__PluginClient: LawalletPluginClient = {
  id: '__PLUGIN_ID__',
  navItems: [
    {
      title: '__PLUGIN_NAME__',
      href: '/admin/plugins/__PLUGIN_ID__',
      icon: Puzzle,
      group: 'platform'
    }
  ],
  Page: __PLUGIN_CAMEL__Page
}
