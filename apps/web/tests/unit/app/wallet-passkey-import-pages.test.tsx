import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const mocks = vi.hoisted(() => ({
  show: (props: Record<string, any>) => (
    <p>{(props.importSources ?? props.passkeyImportSources)[0].label}</p>
  ),
  sources: [] as { label: string; rpId: string }[],
  push: vi.fn(),
  replace: vi.fn()
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push, replace: mocks.replace }),
  notFound: () => {
    throw new Error('NOT_FOUND')
  }
}))
vi.mock('@/lib/config', () => ({
  getConfig: () => ({ passkeyImport: { sources: mocks.sources } })
}))
vi.mock('@/components/wallet/onboarding/login-options', () => ({
  LoginOptions: mocks.show
}))
vi.mock('@/components/wallet/settings/security-screen', () => ({
  SecurityScreen: mocks.show
}))
vi.mock('@/components/shared/passkey-import-panel', () => ({
  PasskeyImportPanel: ({ sources, mode, onDone }: Record<string, any>) => (
    <button onClick={onDone}>{`${mode} ${sources[0].label}`}</button>
  )
}))

import ImportPasskeyPage from '@/app/wallet/(auth)/import-passkey/page'
import LoginPage from '@/app/wallet/(auth)/login/page'
import SecurityPage from '@/app/wallet/(app)/settings/security/page'

beforeEach(() => {
  mocks.sources = [{ label: 'Other app', rpId: 'passkeys.example' }]
})

describe('passkey import sources reach the wallet pages', () => {
  it.each([
    ['login', LoginPage],
    ['security', SecurityPage]
  ])('on %s', (_name, Page) => {
    render(<Page />)
    expect(screen.getByText('Other app')).toBeInTheDocument()
  })

  it('on the import page, which opens the wallet when it is done', async () => {
    render(<ImportPasskeyPage />)
    await userEvent.click(
      screen.getByRole('button', { name: 'signin Other app' })
    )
    expect(mocks.replace).toHaveBeenCalledWith('/wallet')
    await userEvent.click(screen.getAllByRole('button')[0])
    expect(mocks.push).toHaveBeenCalledWith('/wallet/login')
  })

  it('hides the import page when no source is configured', () => {
    mocks.sources = []
    expect(() => ImportPasskeyPage()).toThrow('NOT_FOUND')
  })
})
