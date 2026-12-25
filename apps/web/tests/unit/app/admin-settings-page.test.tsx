import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen } from '@testing-library/react'
import { respondError, settle } from '@/tests/helpers/client-hooks'
import { nav, resetPage } from '@/tests/helpers/admin-page'

vi.mock('next/navigation', async () =>
  (await import('@/tests/helpers/admin-page')).navigationMock()
)
vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/admin-page')).authContextMock()
)
vi.mock('@/components/ui/sidebar', async () =>
  (await import('@/tests/helpers/admin-page')).sidebarMock()
)
vi.mock('@/components/admin/settings/infrastructure-tab', () => ({
  InfrastructureTab: () => <p>infrastructure form</p>
}))
vi.mock('@/components/admin/settings/branding-tab', () => ({
  BrandingTab: () => <p>branding form</p>
}))
vi.mock('@/components/admin/settings/wallet-tab', () => ({
  WalletTab: () => <p>wallet form</p>
}))
vi.mock('@/components/admin/settings/nwc-services-tab', () => ({
  NwcServicesTab: () => <p>nwc-services form</p>
}))
vi.mock('@/components/admin/settings/backup-tab', () => ({
  BackupTab: () => <p>backup form</p>
}))

import SettingsPage from '@/app/admin/settings/page'
import { clearApiCache } from '@/lib/client/hooks/use-api'

async function openTab(tab: string) {
  nav.search = `tab=${tab}`
  await act(async () => {
    render(<SettingsPage />)
  })
  await settle()
}

beforeEach(() => {
  clearApiCache()
  resetPage()
  respondError('get', '/api/settings', 500, 'database unavailable')
})

describe('the settings page when the settings cannot be read', () => {
  it.each(['infrastructure', 'branding', 'wallet', 'nwc-services'])(
    'shows the error in place of the %s form',
    async tab => {
      await openTab(tab)
      expect(await screen.findByRole('alert')).toHaveTextContent(
        'database unavailable'
      )
      expect(screen.queryByText(`${tab} form`)).toBeNull()
    }
  )

  it('still offers backup and restore, which reads no settings', async () => {
    await openTab('backup')
    expect(await screen.findByText('backup form')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
