import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { nip19 } from 'nostr-tools'
import { resetPage } from '@/tests/helpers/admin-page'

const signer = vi.hoisted(() => ({
  bunker: vi.fn(),
  nostrConnect: vi.fn()
}))
vi.mock('@/lib/client/nostr-signer', async original => ({
  ...(await original<object>()),
  hasBrowserExtension: () => false,
  createBunkerSigner: signer.bunker,
  createNostrConnectSigner: signer.nostrConnect
}))
vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/admin-page')).authContextMock()
)
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

import { NostrConnectForm } from '@/components/shared/nostr-connect-form'

const PUBKEY = 'a'.repeat(64)
const BUNKER = `bunker://${PUBKEY}?relay=wss://relay.test`
const NSEC = nip19.nsecEncode(new Uint8Array(32).fill(7))

type Props = Partial<React.ComponentProps<typeof NostrConnectForm>>
function mount(props: Props = {}) {
  const handleSigner = vi.fn(async (...args: unknown[]) => {
    // A remote signer's handler says when it goes ahead.
    ;(args[3] as (() => void) | undefined)?.()
  })
  const onSuccess = vi.fn()
  const onAttempt = vi.fn()
  const user = userEvent.setup()
  render(
    <NostrConnectForm
      handleSigner={handleSigner as never}
      onSuccess={onSuccess}
      onAttempt={onAttempt}
      {...props}
    />
  )
  return { user, handleSigner, onSuccess, onAttempt }
}
const submit = () => screen.getByRole('button', { name: 'Login' })

beforeEach(() => {
  vi.resetAllMocks()
  resetPage()
  signer.bunker.mockResolvedValue({ close: vi.fn() })
  signer.nostrConnect.mockReturnValue(new Promise(() => {}))
})

describe('NostrConnectForm: a private key', () => {
  it.each([
    [false, undefined],
    [true, { secret: NSEC }]
  ])(
    'hands the key itself over only when asked to (%s)',
    async (persistSecret, extra) => {
      const { user, handleSigner, onSuccess } = mount({ persistSecret })
      await user.type(
        screen.getByLabelText(/private key/i, { selector: 'input' }),
        ` ${NSEC} `
      )
      await user.click(submit())

      await waitFor(() => expect(onSuccess).toHaveBeenCalledOnce())
      expect(handleSigner).toHaveBeenCalledExactlyOnceWith(
        expect.anything(),
        'nsec',
        extra
      )
    }
  )

  it('refuses what is not a key, until it is changed', async () => {
    const { user, handleSigner, onAttempt } = mount()
    const field = screen.getByLabelText(/private key/i, { selector: 'input' })
    await user.type(field, 'nsec1wrong')
    await user.click(submit())

    expect(await screen.findByRole('alert')).toBeVisible()
    expect(handleSigner).not.toHaveBeenCalled()
    expect(onAttempt).toHaveBeenLastCalledWith('failed', 'nsec')
    await user.type(field, 'x')
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

describe('NostrConnectForm: a bunker address', () => {
  async function paste(url: string, props: Props = {}) {
    const view = mount(props)
    await view.user.click(screen.getByRole('tab', { name: 'Bunker' }))
    await view.user.click(screen.getByRole('button', { name: /paste/i }))
    await view.user.type(screen.getByPlaceholderText('bunker://...'), url)
    await view.user.click(submit())
    return view
  }

  it.each([
    ['another scheme', `https://${PUBKEY}`],
    ['no key', 'bunker://?relay=wss://relay.test'],
    ['a short key', 'bunker://abc?relay=wss://relay.test'],
    ['no relay', `bunker://${PUBKEY}`],
    ['a relay that is not one', `bunker://${PUBKEY}?relay=http://relay.test`]
  ])('contacts nobody for an address with %s', async (_, url) => {
    const { onAttempt } = await paste(url)

    expect(await screen.findByRole('alert')).toBeVisible()
    expect(signer.bunker).not.toHaveBeenCalled()
    expect(onAttempt).not.toHaveBeenCalledWith(
      expect.anything(),
      'bunker',
      'paste'
    )
  })

  it('signs in with it, and keeps it when asked to', async () => {
    const { handleSigner, onSuccess } = await paste(BUNKER, {
      persistSecret: true
    })

    await waitFor(() => expect(onSuccess).toHaveBeenCalledOnce())
    expect(signer.bunker.mock.calls[0][0]).toBe(BUNKER)
    expect(handleSigner).toHaveBeenCalledWith(
      expect.anything(),
      'bunker',
      { secret: BUNKER },
      expect.any(Function)
    )
  })

  it('says why it did not connect, and lets it be tried again', async () => {
    signer.bunker.mockRejectedValueOnce(new Error('The bunker said no'))
    const { user, onSuccess, onAttempt } = await paste(BUNKER)

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The bunker said no'
    )
    expect(onAttempt).toHaveBeenLastCalledWith('failed', 'bunker', 'paste')
    expect(onSuccess).not.toHaveBeenCalled()

    await user.click(submit())
    await waitFor(() => expect(onSuccess).toHaveBeenCalledOnce())
  })

  it('closes the connection when the sign-in fails after it', async () => {
    const close = vi.fn()
    signer.bunker.mockResolvedValue({ close })
    const { onSuccess } = await paste(BUNKER, {
      handleSigner: async () => {
        throw new Error('Not this account')
      }
    })

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Not this account'
    )
    expect(close).toHaveBeenCalledOnce()
    expect(onSuccess).not.toHaveBeenCalled()
  })
})

describe('NostrConnectForm: pairing with a code', () => {
  const URI = 'nostrconnect://client?relay=wss://relay.test'
  const pair = async () => {
    const view = mount()
    await view.user.click(screen.getByRole('tab', { name: 'Bunker' }))
    return view
  }

  it('gives the code to copy while it waits for the signer', async () => {
    signer.nostrConnect.mockImplementation(({ onURI }) => {
      onURI(URI)
      return new Promise(() => {})
    })
    const { user, onSuccess } = await pair()
    const writeText = vi.spyOn(navigator.clipboard, 'writeText')

    await user.click(await screen.findByRole('button', { name: 'Copy URI' }))
    expect(writeText).toHaveBeenCalledExactlyOnceWith(URI)
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeVisible()
    expect(onSuccess).not.toHaveBeenCalled()
  })

  it('makes a new code after nobody scanned the first', async () => {
    signer.nostrConnect.mockRejectedValueOnce(new Error('Operation timed out'))
    const { user, onAttempt } = await pair()

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Connection timed out. Make sure your signer app scanned the QR code.'
    )
    expect(onAttempt).toHaveBeenLastCalledWith('failed', 'bunker', 'qr')

    signer.nostrConnect.mockImplementation(({ onURI }) => {
      onURI(URI)
      return new Promise(() => {})
    })
    await user.click(screen.getByRole('button', { name: 'Try again' }))
    expect(
      await screen.findByRole('button', { name: 'Copy URI' })
    ).toBeVisible()
    expect(signer.nostrConnect).toHaveBeenCalledTimes(2)
  })
})
