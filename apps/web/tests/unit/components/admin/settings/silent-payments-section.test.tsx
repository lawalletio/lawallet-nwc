import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { SettingsData } from '@/lib/client/hooks/use-settings'

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

import { SilentPaymentsSection } from '@/components/admin/settings/silent-payments-section'

function mount(settings: SettingsData | null) {
  const saveSetting = vi.fn(async (_patch: Record<string, string>) => {})
  render(
    <SilentPaymentsSection settings={settings} saveSetting={saveSetting} />
  )
  return { saveSetting, user: userEvent.setup() }
}

const silent = () =>
  screen.getByRole('switch', { name: 'Enable silent payments' })
const bolt12 = () =>
  screen.getByRole('switch', { name: 'Enable BOLT12 offers' })
const dnsProvider = () => screen.getByRole('combobox', { name: 'DNS provider' })

beforeEach(() => {
  vi.clearAllMocks()
})

describe('SilentPaymentsSection', () => {
  it('keeps both features off until a DNS provider is chosen', async () => {
    const { user, saveSetting } = mount({ integration_cloudflare_dns: 'true' })

    expect(dnsProvider()).toHaveTextContent('Choose a DNS integration')
    expect(silent()).toBeDisabled()
    expect(bolt12()).toBeDisabled()
    await user.click(silent())
    expect(saveSetting).not.toHaveBeenCalled()
  })

  it('cannot turn a feature on when the stored provider is no longer set up', () => {
    mount({
      silent_payments_dns_provider: 'vercel_dns',
      integration_vercel_dns: 'false'
    })

    expect(silent()).toBeDisabled()
    expect(bolt12()).toBeDisabled()
  })

  it.each([
    ['silent payments', 'silent_payments_enabled', silent],
    ['BOLT12 offers', 'bolt12_offers_enabled', bolt12]
  ])(
    'can turn %s off after the provider went away, but not on again',
    async (_, key, feature) => {
      const { user, saveSetting } = mount({
        silent_payments_dns_provider: 'vercel_dns',
        [key]: 'true',
        integration_vercel_dns: 'false'
      } as SettingsData)

      await user.click(feature())

      expect(saveSetting).toHaveBeenCalledExactlyOnceWith({ [key]: 'false' })
      expect(feature()).not.toBeChecked()
      expect(feature()).toBeDisabled()
    }
  )

  it('offers only the DNS integrations that are set up', async () => {
    const { user } = mount({ integration_cloudflare_dns: 'true' })

    await user.click(dnsProvider())

    expect(
      await screen.findByRole('option', { name: 'Cloudflare DNS' })
    ).not.toHaveAttribute('aria-disabled', 'true')
    expect(
      screen.getByRole('option', { name: 'Vercel DNS (not set up)' })
    ).toHaveAttribute('aria-disabled', 'true')
  })

  it('saves the DNS provider the admin picked and unlocks the switches', async () => {
    const { user, saveSetting } = mount({ integration_cloudflare_dns: 'true' })

    await user.click(dnsProvider())
    await user.click(
      await screen.findByRole('option', { name: 'Cloudflare DNS' })
    )

    expect(saveSetting).toHaveBeenCalledTimes(1)
    expect(saveSetting).toHaveBeenCalledWith({
      silent_payments_dns_provider: 'cloudflare_dns'
    })
    await waitFor(() => expect(silent()).toBeEnabled())
    expect(dnsProvider()).toHaveTextContent('Cloudflare DNS')
  })

  it("goes back to the previous provider and shows the server's error when the change is refused", async () => {
    const { user, saveSetting } = mount({
      silent_payments_dns_provider: 'vercel_dns',
      integration_vercel_dns: 'true',
      integration_cloudflare_dns: 'true'
    })
    saveSetting.mockRejectedValueOnce(new Error('Cloudflare token rejected'))

    await user.click(dnsProvider())
    await user.click(
      await screen.findByRole('option', { name: 'Cloudflare DNS' })
    )

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Cloudflare token rejected')
    )
    expect(dnsProvider()).toHaveTextContent('Vercel DNS')
  })

  it('shows the stored state of each feature', () => {
    mount({
      silent_payments_dns_provider: 'vercel_dns',
      integration_vercel_dns: 'true',
      silent_payments_enabled: 'true',
      bolt12_offers_enabled: 'false'
    })

    expect(silent()).toBeChecked()
    expect(bolt12()).not.toBeChecked()
  })

  it('saves each feature under its own setting, with the state chosen', async () => {
    const { user, saveSetting } = mount({
      silent_payments_dns_provider: 'vercel_dns',
      integration_vercel_dns: 'true',
      silent_payments_enabled: 'true'
    })

    await user.click(bolt12())
    await waitFor(() => expect(bolt12()).toBeEnabled())
    await user.click(silent())

    expect(saveSetting.mock.calls).toEqual([
      [{ bolt12_offers_enabled: 'true' }],
      [{ silent_payments_enabled: 'false' }]
    ])
  })

  it("puts the switch back and shows the server's error when enabling fails", async () => {
    const { user, saveSetting } = mount({
      silent_payments_dns_provider: 'vercel_dns',
      integration_vercel_dns: 'true'
    })
    saveSetting.mockRejectedValueOnce(new Error('Zone is not DNSSEC-signed'))

    await user.click(silent())

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Zone is not DNSSEC-signed')
    )
    expect(silent()).not.toBeChecked()
  })

  it('points to the integrations page for credentials', () => {
    mount(null)

    expect(screen.getByRole('link', { name: 'Integrations' })).toHaveAttribute(
      'href',
      '/admin/integrations'
    )
  })
})
