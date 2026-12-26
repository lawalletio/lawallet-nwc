import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { getPublicKey } from 'nostr-tools/pure'
import { nip19 } from 'nostr-tools'

const login = vi.hoisted(() => vi.fn())
vi.mock('@/components/admin/auth-context', () => ({
  useAuth: () => ({ login })
}))
const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

import { InlineAuth } from '@/components/activate/inline-auth'

const create = () => screen.getByRole('button', { name: 'Create & activate' })

async function atNewKey(props = {}) {
  const user = userEvent.setup()
  const onAuthStart = vi.fn()
  render(<InlineAuth onAuthStart={onAuthStart} {...props} />)
  await user.click(screen.getByRole('button', { name: 'Nostr' }))
  return { user, onAuthStart }
}

beforeEach(() => {
  login.mockReset()
  toast.error.mockReset()
})

describe('activating a card with a new Nostr key', () => {
  it('signs in with the key it showed, once the holder says it is saved', async () => {
    login.mockReturnValue(new Promise(() => {}))
    const { user, onAuthStart } = await atNewKey()
    expect(create()).toBeDisabled()

    await user.click(screen.getByRole('checkbox'))
    await user.click(create())

    expect(onAuthStart).toHaveBeenCalledOnce()
    expect(login).toHaveBeenCalledOnce()
    const [signer, method, { secret }] = login.mock.calls[0] as [
      { getPublicKey(): Promise<string> },
      string,
      { secret: string }
    ]
    expect(method).toBe('nsec')
    const key = nip19.decode(secret)
    expect(await signer.getPublicKey()).toBe(
      getPublicKey(key.data as Uint8Array)
    )
    // Nothing may change the key, or start a second sign-in, meanwhile.
    expect(screen.getByRole('button', { name: 'Activating…' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Back' })).toBeDisabled()
  })

  it.each([
    ['why it failed', new Error('The server is down'), 'The server is down'],
    ['that it failed when nothing says why', 'x', 'Could not connect']
  ])(
    'says %s, and the same key can be tried again',
    async (_, reason, text) => {
      login.mockRejectedValueOnce(reason).mockResolvedValueOnce(undefined)
      const { user } = await atNewKey()
      await user.click(screen.getByRole('checkbox'))
      await user.click(create())

      expect(await screen.findByText(text)).toBeInTheDocument()
      await user.click(create())
      await waitFor(() => expect(login).toHaveBeenCalledTimes(2))
      expect(screen.queryByText(text)).toBeNull()
      expect(login.mock.calls[1][2]).toEqual(login.mock.calls[0][2])
    }
  )

  it('goes back to the other ways of signing in', async () => {
    const { user } = await atNewKey()
    await user.click(screen.getByRole('button', { name: 'Back' }))
    expect(
      screen.getByRole('link', { name: 'I already have an account' })
    ).toHaveAttribute('href', '/wallet/login')
  })

  it('lets the page open its own sign-in instead of leaving it', async () => {
    const onHaveAccount = vi.fn()
    const user = userEvent.setup()
    render(<InlineAuth onAuthStart={vi.fn()} onHaveAccount={onHaveAccount} />)
    await user.click(
      screen.getByRole('button', { name: 'I already have an account' })
    )
    expect(onHaveAccount).toHaveBeenCalledOnce()
    expect(screen.queryByRole('link')).toBeNull()
  })
})
