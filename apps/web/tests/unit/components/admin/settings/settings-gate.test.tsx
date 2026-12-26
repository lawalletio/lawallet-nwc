import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  resetHarness,
  respond,
  respondError
} from '@/tests/helpers/client-hooks'

vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)

import { SettingsGate } from '@/components/admin/settings/settings-gate'
import { BrandingTab } from '@/components/admin/settings/branding-tab'
import { WalletTab } from '@/components/admin/settings/wallet-tab'
import { ThemeProvider } from '@/lib/client/theme-context'
import { clearApiCache } from '@/lib/client/hooks/use-api'

const PATH = '/api/settings'
const FULL = {
  listener_enabled: 'false',
  community_name: 'La Crypta',
  registration_ln_enabled: 'true',
  registration_ln_address: 'treasury@example.com',
  registration_price: '500'
}

beforeEach(() => {
  clearApiCache()
  resetHarness()
  respond('get', '/api/remote-wallets', [])
})

describe('SettingsGate', () => {
  it.each([
    ['branding', BrandingTab, 'La Crypta'],
    ['wallet', WalletTab, 'treasury@example.com']
  ])(
    'shows no %s form when the settings cannot be read, and fills it after a retry',
    async (_name, Tab, stored) => {
      const user = userEvent.setup()
      respondError('get', PATH, 500, 'database unavailable')
      render(
        <ThemeProvider>
          <SettingsGate>
            <Tab />
          </SettingsGate>
        </ThemeProvider>
      )

      expect(await screen.findByRole('alert')).toHaveTextContent(
        'database unavailable'
      )
      expect(screen.queryByRole('textbox')).toBeNull()
      expect(screen.queryByRole('switch')).toBeNull()

      respond('get', PATH, FULL)
      await user.click(screen.getByRole('button', { name: 'Retry' }))

      expect(await screen.findByDisplayValue(stored)).toBeInTheDocument()
    }
  )

  it('does not take the public fields for the stored settings', async () => {
    respond('get', PATH, { community_name: 'La Crypta', domain: 'x.example' })
    render(<SettingsGate>form</SettingsGate>)

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The server did not send the full settings.'
    )
    expect(screen.queryByText('form')).toBeNull()
  })

  it('waits for the answer without showing a form or an error', async () => {
    respond('get', PATH, FULL)
    render(<SettingsGate>form</SettingsGate>)

    expect(screen.queryByText('form')).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(await screen.findByText('form')).toBeInTheDocument()
  })
})
