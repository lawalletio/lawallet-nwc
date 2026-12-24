// @vitest-environment happy-dom
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

const settings = vi.hoisted(() => ({ current: {} as Record<string, string> }))

const nav = vi.hoisted(() => ({
  router: { replace: () => {}, push: () => {} },
  params: new URLSearchParams()
}))
vi.mock('next/navigation', () => ({
  useRouter: () => nav.router,
  useSearchParams: () => nav.params
}))
vi.mock('@/lib/client/hooks/use-settings', () => ({
  useSettings: () => ({ data: settings.current, loading: false })
}))
// One stable object: the tab lists `apiClient` in an effect's dependencies.
const auth = vi.hoisted(() => ({
  logout: () => {},
  apiClient: { post: () => new Promise(() => {}) }
}))
vi.mock('@/components/admin/auth-context', () => ({ useAuth: () => auth }))
vi.mock('@/components/admin/settings/domain-onboarding-wizard', () => ({
  DomainOnboardingWizard: () => null
}))
vi.mock('@/components/admin/settings/email-settings-section', () => ({
  EmailSettingsSection: () => null
}))
vi.mock('@/components/admin/settings/silent-payments-section', () => ({
  SilentPaymentsSection: () => null
}))

import { InfrastructureTab } from '@/components/admin/settings/infrastructure-tab'

afterEach(cleanup)

describe('instance endpoint field', () => {
  it('shows an unset endpoint as empty, with the suggestion as placeholder', () => {
    settings.current = {}
    render(<InfrastructureTab />)

    const field = screen.getByLabelText(
      'This instance endpoint'
    ) as HTMLInputElement
    // A pre-filled value would read as "configured" while sign-in refuses.
    expect(field.value).toBe('')
    expect(field.placeholder).toBe(window.location.origin)
    expect(screen.getByText(/^Not set\./)).toBeTruthy()
  })

  it('shows a stored endpoint as it is', () => {
    settings.current = { endpoint: 'https://app.example.com' }
    render(<InfrastructureTab />)

    const field = screen.getByLabelText(
      'This instance endpoint'
    ) as HTMLInputElement
    expect(field.value).toBe('https://app.example.com')
    expect(screen.queryByText(/^Not set\./)).toBeNull()
  })
})
