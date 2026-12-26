import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const PUBKEY = 'f'.repeat(64)
const ADDRESS = 'Alice@Example.com'

const mocks = vi.hoisted(() => ({
  status: 'authenticated' as 'authenticated' | 'unauthenticated',
  pubkey: null as string | null,
  signer: null as { id: string } | null,
  requestSigner: vi.fn(),
  me: null as {
    lightningAddress: string | null
    accountTransfer?: unknown
  } | null,
  requestedPaths: [] as (string | null)[],
  fetchIdentityClaims: vi.fn(),
  setNip05Claim: vi.fn(),
  toastError: vi.fn()
}))

vi.mock('@/components/admin/auth-context', () => ({
  useAuth: () => ({
    status: mocks.status,
    pubkey: mocks.pubkey,
    signer: mocks.signer,
    requestSigner: mocks.requestSigner
  })
}))

vi.mock('@/lib/client/hooks/use-api', () => ({
  useApi: (path: string | null) => {
    mocks.requestedPaths.push(path)
    return {
      data: path ? mocks.me : null,
      loading: false,
      error: null,
      refetch: async () => undefined
    }
  }
}))

vi.mock('@/lib/client/nostr-profile', () => ({
  useNostrProfile: () => ({
    profile: null,
    loading: false,
    updateProfile: vi.fn()
  })
}))

vi.mock('@/lib/client/nostr-publish', () => ({
  fetchIdentityClaims: mocks.fetchIdentityClaims,
  setNip05Claim: mocks.setNip05Claim
}))

vi.mock('sonner', () => ({
  toast: { error: mocks.toastError, success: vi.fn() }
}))

import { Nip05ClaimDialog } from '@/components/wallet/home/nip05-claim-dialog'
import {
  readClaimStatus,
  writeClaimStatus
} from '@/lib/client/nip05-claim-status'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** Lets the "home screen settled" delay elapse. */
const settle = () => act(() => vi.advanceTimersByTimeAsync(1500))

/** Mounts the dialog and waits for it to ask. */
async function openDialog() {
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
  render(<Nip05ClaimDialog />)
  await settle()
  await screen.findByRole('dialog')
  return user
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  vi.clearAllMocks()
  window.localStorage.clear()
  mocks.status = 'authenticated'
  mocks.pubkey = PUBKEY
  mocks.signer = { id: 'session-signer' }
  mocks.me = { lightningAddress: ADDRESS }
  mocks.requestedPaths = []
  mocks.fetchIdentityClaims.mockResolvedValue(null)
  mocks.setNip05Claim.mockResolvedValue(null)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('Nip05ClaimDialog prompt', () => {
  it('offers to publish the claim when the Nostr key does not advertise the address', async () => {
    await openDialog()

    expect(
      screen.getByRole('heading', { name: 'Tell Nostr this address is yours.' })
    ).toBeInTheDocument()
    expect(
      screen.getByText(
        'Publish a signed claim so Nostr apps can verify your address and find you among example.com members.'
      )
    ).toBeInTheDocument()
    expect(screen.getByText('@example.com')).toBeInTheDocument()
    expect(
      screen.getByRole('img', { name: 'Not claimed yet' })
    ).toBeInTheDocument()
    expect(mocks.fetchIdentityClaims).toHaveBeenCalledExactlyOnceWith(PUBKEY)
  })

  it('waits for the home screen to settle before asking the relays', async () => {
    render(<Nip05ClaimDialog />)

    await act(() => vi.advanceTimersByTimeAsync(1400))

    expect(mocks.fetchIdentityClaims).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()

    await act(() => vi.advanceTimersByTimeAsync(200))
    expect(mocks.fetchIdentityClaims).toHaveBeenCalledTimes(1)
  })

  it('remembers a claim that is already on the key without asking', async () => {
    mocks.fetchIdentityClaims.mockResolvedValue({
      tags: [
        ['i', 'github:alice', 'gist'],
        ['i', 'nip05:example.com', 'alice']
      ]
    })

    render(<Nip05ClaimDialog />)
    await settle()

    await waitFor(() =>
      expect(readClaimStatus(PUBKEY, ADDRESS)).toBe('claimed')
    )
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('stays silent and records nothing when no relay answers', async () => {
    mocks.fetchIdentityClaims.mockRejectedValue(
      new Error('No Nostr relay answered')
    )

    render(<Nip05ClaimDialog />)
    await settle()

    expect(mocks.fetchIdentityClaims).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(readClaimStatus(PUBKEY, ADDRESS)).toBeNull()
  })

  it.each(['claimed', 'dismissed'] as const)(
    'does not ask again on a device where the claim is already %s',
    async status => {
      writeClaimStatus(PUBKEY, ADDRESS, status)

      render(<Nip05ClaimDialog />)
      await settle()

      expect(mocks.fetchIdentityClaims).not.toHaveBeenCalled()
      expect(screen.queryByRole('dialog')).toBeNull()
    }
  )

  it('holds back while the account transfer notice is up', async () => {
    mocks.me = { lightningAddress: ADDRESS, accountTransfer: { id: 't-1' } }

    render(<Nip05ClaimDialog />)
    await settle()

    expect(mocks.fetchIdentityClaims).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('does nothing for a user without a Lightning address', async () => {
    mocks.me = { lightningAddress: null }

    render(<Nip05ClaimDialog />)
    await settle()

    expect(mocks.fetchIdentityClaims).not.toHaveBeenCalled()
  })

  it('does not load the profile of a signed-out visitor', async () => {
    mocks.status = 'unauthenticated'
    mocks.pubkey = null

    render(<Nip05ClaimDialog />)
    await settle()

    expect(mocks.requestedPaths).not.toContain('/api/users/me')
    expect(mocks.fetchIdentityClaims).not.toHaveBeenCalled()
  })

  it('shows the exact tag that would be published', async () => {
    const user = await openDialog()

    await user.click(screen.getByText('What gets published'))

    expect(
      screen.getByText('["i", "nip05:example.com", "alice"]')
    ).toBeInTheDocument()
  })
})

describe('Nip05ClaimDialog dismissal', () => {
  it('remembers Not now so the prompt does not come back on this device', async () => {
    const user = await openDialog()

    await user.click(screen.getByRole('button', { name: 'Not now' }))

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(readClaimStatus(PUBKEY, ADDRESS)).toBe('dismissed')
    expect(mocks.setNip05Claim).not.toHaveBeenCalled()
  })

  it('treats Escape as Not now', async () => {
    const user = await openDialog()

    await user.keyboard('{Escape}')

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(readClaimStatus(PUBKEY, ADDRESS)).toBe('dismissed')
  })
})

describe('Nip05ClaimDialog publishing', () => {
  it('signs with the session signer, reports each stage and confirms the claim', async () => {
    const publish = deferred<null>()
    mocks.setNip05Claim.mockReturnValue(publish.promise)
    const user = await openDialog()

    await user.click(screen.getByRole('button', { name: 'Publish to Nostr' }))

    expect(mocks.setNip05Claim).toHaveBeenCalledExactlyOnceWith(
      { id: 'session-signer' },
      ADDRESS,
      true,
      { onSigned: expect.any(Function) }
    )
    expect(mocks.requestSigner).not.toHaveBeenCalled()
    expect(
      screen.getByRole('button', { name: 'Waiting for your signature…' })
    ).toBeDisabled()

    const { onSigned } = mocks.setNip05Claim.mock.calls[0][3]
    act(() => onSigned())
    expect(
      screen.getByRole('button', { name: 'Sending to relays…' })
    ).toBeDisabled()

    await act(async () => publish.resolve(null))
    expect(
      await screen.findByRole('heading', { name: 'You’re on the map.' })
    ).toBeInTheDocument()
    expect(
      screen.getByText(`Nostr apps can now verify ${ADDRESS} as yours.`)
    ).toBeInTheDocument()
    expect(screen.getByRole('img', { name: 'Claimed' })).toBeInTheDocument()
    expect(readClaimStatus(PUBKEY, ADDRESS)).toBe('claimed')
  })

  it('keeps the claim recorded when the success screen is closed', async () => {
    const user = await openDialog()
    await user.click(screen.getByRole('button', { name: 'Publish to Nostr' }))

    await user.click(await screen.findByRole('button', { name: 'Done' }))

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(readClaimStatus(PUBKEY, ADDRESS)).toBe('claimed')
  })

  it('asks the user to unlock a signer when the session has none', async () => {
    mocks.signer = null
    mocks.requestSigner.mockResolvedValue({ id: 'unlocked-signer' })
    const user = await openDialog()

    await user.click(screen.getByRole('button', { name: 'Publish to Nostr' }))

    await screen.findByRole('heading', { name: 'You’re on the map.' })
    expect(mocks.requestSigner).toHaveBeenCalledTimes(1)
    expect(mocks.setNip05Claim.mock.calls[0][0]).toEqual({
      id: 'unlocked-signer'
    })
  })

  it('cannot be dismissed or submitted again while the signature is pending', async () => {
    const publish = deferred<null>()
    mocks.setNip05Claim.mockReturnValue(publish.promise)
    const user = await openDialog()
    await user.click(screen.getByRole('button', { name: 'Publish to Nostr' }))

    expect(screen.getByRole('button', { name: 'Not now' })).toBeDisabled()
    await user.click(
      screen.getByRole('button', { name: 'Waiting for your signature…' })
    )
    await user.keyboard('{Escape}')

    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(mocks.setNip05Claim).toHaveBeenCalledTimes(1)
    expect(readClaimStatus(PUBKEY, ADDRESS)).toBeNull()
    await act(async () => publish.resolve(null))
  })

  it('reports a failed publish, records nothing and lets the user try again', async () => {
    mocks.setNip05Claim.mockRejectedValueOnce(new Error('User rejected'))
    const user = await openDialog()

    await user.click(screen.getByRole('button', { name: 'Publish to Nostr' }))

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledExactlyOnceWith(
        'Couldn’t publish your claim',
        { description: 'User rejected' }
      )
    )
    expect(readClaimStatus(PUBKEY, ADDRESS)).toBeNull()
    expect(screen.queryByText('You’re on the map.')).toBeNull()

    await user.click(screen.getByRole('button', { name: 'Publish to Nostr' }))
    expect(
      await screen.findByRole('heading', { name: 'You’re on the map.' })
    ).toBeInTheDocument()
  })

  it('reports a cancelled signer unlock as a failed publish', async () => {
    mocks.signer = null
    mocks.requestSigner.mockRejectedValue('cancelled')
    const user = await openDialog()

    await user.click(screen.getByRole('button', { name: 'Publish to Nostr' }))

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledExactlyOnceWith(
        'Couldn’t publish your claim',
        { description: undefined }
      )
    )
    expect(mocks.setNip05Claim).not.toHaveBeenCalled()
  })
})
