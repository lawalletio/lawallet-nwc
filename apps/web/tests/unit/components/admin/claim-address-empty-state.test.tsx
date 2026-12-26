import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

vi.mock('@/lib/client/hooks/use-settings', () => ({ useSettings: vi.fn() }))

import { ClaimAddressEmptyState } from '@/components/admin/claim-address-empty-state'
import { useSettings, type SettingsData } from '@/lib/client/hooks/use-settings'

function renderEmptyState(data: SettingsData | null) {
  vi.mocked(useSettings).mockReturnValue({ data, loading: false } as ReturnType<
    typeof useSettings
  >)
  const onClaim = vi.fn()
  render(<ClaimAddressEmptyState onClaim={onClaim} />)
  return onClaim
}

describe('ClaimAddressEmptyState', () => {
  it("previews the address on the community's own domain", () => {
    renderEmptyState({ domain: ' pay.example.com ' })

    expect(screen.getByText('@pay.example.com')).toBeInTheDocument()
    expect(
      screen.getByRole('heading', { name: 'Claim your Lightning address.' })
    ).toBeInTheDocument()
  })

  it.each([
    ['no domain is configured', {}],
    ['the domain is blank', { domain: '  ' }],
    ['settings have not loaded', null]
  ])('previews a lawallet.io address when %s', (_label, data) => {
    renderEmptyState(data)

    expect(screen.getByText('@lawallet.io')).toBeInTheDocument()
  })

  it('starts the claim when asked', async () => {
    const user = userEvent.setup()
    const onClaim = renderEmptyState({ domain: 'example.com' })

    await user.click(screen.getByRole('button', { name: 'Claim now' }))

    expect(onClaim).toHaveBeenCalledOnce()
  })
})
