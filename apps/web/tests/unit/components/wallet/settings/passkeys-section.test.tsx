import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const mocks = vi.hoisted(() => ({
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  toastWarning: vi.fn(),
  invalidate: vi.fn(),
  finishImport: vi.fn()
}))

vi.mock('sonner', () => ({
  toast: {
    error: mocks.toastError,
    success: mocks.toastSuccess,
    warning: mocks.toastWarning
  }
}))
vi.mock('@/components/admin/auth-context', () => ({
  useAuth: () => ({ jwt: 'jwt' })
}))
vi.mock('@/lib/client/hooks/use-passkeys', () => ({
  usePasskeys: () => ({ credentials: [], loading: false })
}))
vi.mock('@/lib/client/hooks/use-api', async original => ({
  ...(await original<typeof import('@/lib/client/hooks/use-api')>()),
  invalidateApiPath: mocks.invalidate
}))
vi.mock('@/lib/client/passkey-api', async original => ({
  ...(await original<typeof import('@/lib/client/passkey-api')>()),
  isPasskeySupported: () => true
}))
vi.mock('@/lib/client/passkey-import', async original => ({
  ...(await original<typeof import('@/lib/client/passkey-import')>()),
  copyRememberedSource: vi.fn()
}))
vi.mock('@/components/shared/passkey-import-panel', () => ({
  PasskeyImportPanel: ({ mode, token, onDone }: Record<string, any>) => (
    <button
      onClick={() => {
        mocks.finishImport()
        onDone()
      }}
    >
      {`${mode} with ${token}`}
    </button>
  )
}))

import { PasskeysSection } from '@/components/wallet/settings/passkeys-section'
import {
  copyRememberedSource,
  readRememberedSource,
  rememberSource
} from '@/lib/client/passkey-import'
import { PasskeyError } from '@/lib/client/passkey-api'

const SOURCES = [{ label: 'Other app', rpId: 'passkeys.example' }]
const ENTRY = {
  rpId: 'passkeys.example',
  credentialId: 'c291cmNl',
  pubkey: 'c'.repeat(64)
}
const copyButton = () =>
  screen.getByRole('button', { name: 'Make a LaWallet passkey' })

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
})

describe('PasskeysSection with a remembered passkey', () => {
  it('replaces it with a LaWallet copy and passes on its warning', async () => {
    rememberSource(ENTRY)
    vi.mocked(copyRememberedSource).mockResolvedValue({
      warnings: ['A recovery copy failed.']
    } as never)
    render(<PasskeysSection importSources={SOURCES} />)
    await userEvent.click(copyButton())
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalled())
    expect(copyRememberedSource).toHaveBeenCalledWith(ENTRY, 'jwt', SOURCES)
    expect(mocks.toastWarning).toHaveBeenCalledWith('A recovery copy failed.')
    expect(mocks.invalidate).toHaveBeenCalledWith(
      '/api/auth/passkey/credentials'
    )
    expect(screen.queryByText('Passkey from another app')).toBeNull()
  })

  it.each([
    ['cancelled', 0],
    ['store-failed', 1]
  ] as const)('keeps it when the copy is %s', async (kind, toasts) => {
    rememberSource(ENTRY)
    vi.mocked(copyRememberedSource).mockRejectedValue(
      new PasskeyError(kind, 'failed')
    )
    render(<PasskeysSection importSources={SOURCES} />)
    await userEvent.click(copyButton())
    await waitFor(() => expect(copyButton()).toBeEnabled())
    expect(mocks.toastError).toHaveBeenCalledTimes(toasts)
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
    expect(readRememberedSource()).toEqual(ENTRY)
  })

  it('forgets it on request', async () => {
    rememberSource(ENTRY)
    render(<PasskeysSection importSources={SOURCES} />)
    await userEvent.click(
      screen.getByRole('button', { name: 'Forget it on this device' })
    )
    expect(readRememberedSource()).toBeNull()
    expect(screen.queryByText('Passkey from another app')).toBeNull()
  })
})

describe('PasskeysSection import', () => {
  const open = { name: 'Use a passkey from another app' }

  it('is offered only when a source is configured', () => {
    render(<PasskeysSection />)
    expect(screen.queryByRole('button', open)).toBeNull()
  })

  it('links to the signed-in account and shows what was remembered', async () => {
    mocks.finishImport.mockImplementation(() => rememberSource(ENTRY))
    render(<PasskeysSection importSources={SOURCES} />)
    await userEvent.click(screen.getByRole('button', open))
    await userEvent.click(
      await screen.findByRole('button', { name: 'link with jwt' })
    )
    expect(
      await screen.findByText('Passkey from another app')
    ).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(mocks.invalidate).toHaveBeenCalledWith(
      '/api/auth/passkey/credentials'
    )
  })
})
