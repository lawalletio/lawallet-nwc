import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { stubFetch } from '@/tests/helpers/stub-fetch'

const mocks = vi.hoisted(() => ({
  refetch: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  signEvent: vi.fn(),
  close: vi.fn()
}))

vi.mock('@/components/admin/auth-context', () => ({
  useAuth: () => ({ jwt: 'jwt-token', login: vi.fn() })
}))
vi.mock('@/lib/client/hooks/use-account', () => ({
  useAccount: () => ({ refetch: mocks.refetch })
}))
vi.mock('@/lib/client/nostr-profile', () => ({
  useNostrProfile: () => ({ profile: null, updateProfile: vi.fn() })
}))
vi.mock('sonner', () => ({
  toast: { success: mocks.toastSuccess, error: mocks.toastError }
}))
vi.mock('@/lib/client/nostr-signer', () => ({
  createNsecSigner: vi.fn(),
  createBrowserSigner: vi.fn(),
  createBunkerSigner: vi.fn(async () => ({
    signEvent: mocks.signEvent,
    close: mocks.close
  })),
  createNostrConnectSigner: vi.fn(() => new Promise(() => {})),
  hasBrowserExtension: vi.fn(() => false)
}))

import { MergeDialog } from '@/components/admin/account/merge-dialog'

const json = (body: unknown) => new Response(JSON.stringify(body))

/** The dialog with a connected bunker that was asked to sign the proof. */
async function askToSign() {
  const view = render(<MergeDialog open onOpenChange={vi.fn()} />)
  const user = userEvent.setup()
  await user.click(screen.getByRole('tab', { name: /bunker/i }))
  await user.click(screen.getByRole('button', { name: /paste url/i }))
  await user.type(
    screen.getByLabelText('Bunker URL'),
    `bunker://${'b'.repeat(64)}?relay=wss://relay.example`
  )
  await user.click(screen.getByRole('button', { name: 'Prove ownership' }))
  await waitFor(() => expect(mocks.signEvent).toHaveBeenCalled())
  return view
}

describe('MergeDialog closed while a bunker is asked to sign', () => {
  beforeEach(() => vi.clearAllMocks())

  it('links nothing', async () => {
    const fetchMock = stubFetch(async () =>
      json({ challenge: 'c', nonce: 'n' })
    )
    // As the real signer: closing it rejects what it was asked.
    mocks.signEvent.mockReturnValue(
      new Promise((_, reject) => {
        mocks.close.mockImplementation(() => reject(new Error('closed')))
      })
    )
    const { rerender } = await askToSign()

    rerender(<MergeDialog open={false} onOpenChange={vi.fn()} />)
    await waitFor(() => expect(mocks.close).toHaveBeenCalledTimes(1))
    await act(async () => {})

    // Only the challenge was asked for; no proof was sent.
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
    expect(mocks.toastError).not.toHaveBeenCalled()
  })

  it('does not open the merge preview the next time', async () => {
    let answer: ((res: Response) => void) | null = null
    stubFetch(async (url: string) => {
      if (url.endsWith('/link/begin')) {
        return json({ challenge: 'c', nonce: 'n' })
      }
      if (url.endsWith('/link/verify')) {
        return json({ linked: false, mergeTicket: 'ticket' })
      }
      return new Promise<Response>(resolve => {
        answer = resolve
      })
    })
    mocks.signEvent.mockResolvedValue({ id: 'signed' })
    const { rerender } = await askToSign()
    await waitFor(() => expect(answer).not.toBeNull())

    rerender(<MergeDialog open={false} onOpenChange={vi.fn()} />)
    await waitFor(() => expect(mocks.close).toHaveBeenCalled())
    await act(async () =>
      answer!(
        json({
          survivor: { identities: [], primaryPubkey: 'a', relays: [] },
          absorbed: { identities: [], primaryPubkey: 'b', relays: [] }
        })
      )
    )
    rerender(<MergeDialog open onOpenChange={vi.fn()} />)

    expect(
      screen.getByRole('heading', { name: 'Link or merge an account' })
    ).toBeInTheDocument()
  })
})

describe('MergeDialog once a bunker signed the proof', () => {
  beforeEach(() => vi.clearAllMocks())

  it('closes the bunker connection when the preview opens', async () => {
    mocks.close.mockReset()
    const side = (primaryPubkey: string) => ({
      identities: [],
      primaryPubkey,
      relays: []
    })
    stubFetch(async (url: string) => {
      if (url.endsWith('/link/begin')) {
        return json({ challenge: 'c', nonce: 'n' })
      }
      if (url.endsWith('/link/verify')) {
        return json({ linked: false, mergeTicket: 'ticket' })
      }
      return json({ survivor: side('a'), absorbed: side('b') })
    })
    mocks.signEvent.mockResolvedValue({ id: 'signed' })
    await askToSign()

    await waitFor(() => expect(mocks.close).toHaveBeenCalledTimes(1))
    expect(mocks.toastError).not.toHaveBeenCalled()
  })
})
