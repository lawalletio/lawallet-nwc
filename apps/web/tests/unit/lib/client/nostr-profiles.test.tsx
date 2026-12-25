import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import {
  NostrProfileProvider,
  useNostrProfile,
  type RetryProfileLookup,
  useNostrProfiles
} from '@/lib/client/nostr-profile'
import { clearNostrProfileCache } from '@/lib/client/cache/nostr-profile-cache'
import { normalizeNostrPubkey } from '@/lib/nostr/profile'

const { apiPostMock } = vi.hoisted(() => ({ apiPostMock: vi.fn() }))

vi.mock('@/components/admin/auth-context', () => ({
  useAuth: () => ({
    status: 'authenticated',
    apiClient: {
      post: apiPostMock
    }
  })
}))

const PK_A = 'a'.repeat(64)
const PK_B = 'b'.repeat(64)
const NPUB_A = normalizeNostrPubkey(PK_A)?.npub ?? 'npub-a'
const NPUB_B = normalizeNostrPubkey(PK_B)?.npub ?? 'npub-b'

function apiProfile(pubkey: string, name: string) {
  const normalized = normalizeNostrPubkey(pubkey)
  if (!normalized) throw new Error('bad pubkey')
  return {
    pubkey: normalized.pubkey,
    npub: normalized.npub,
    name,
    fetchedAt: Date.now()
  }
}

function Probe({ pubkeys }: { pubkeys: string[] }) {
  const { profiles, loading } = useNostrProfiles(pubkeys)
  return (
    <div data-testid="out" data-loading={loading}>
      {JSON.stringify(
        Object.fromEntries(
          Object.entries(profiles).map(([pk, p]) => [pk, p?.name ?? null])
        )
      )}
    </div>
  )
}

function SingleProbe({
  pubkey,
  force = false
}: {
  pubkey: string
  force?: boolean
}) {
  const { profile, loading } = useNostrProfile(pubkey, { force })
  return (
    <div data-testid="single" data-loading={loading}>
      {profile?.name ?? 'missing'}
    </div>
  )
}

function renderProbe(pubkeys: string[]) {
  return render(
    <NostrProfileProvider>
      <Probe pubkeys={pubkeys} />
    </NostrProfileProvider>
  )
}

beforeEach(() => {
  window.localStorage.clear()
  apiPostMock.mockReset()
})

describe('useNostrProfiles', () => {
  it('resolves many pubkeys in one batched API request', async () => {
    apiPostMock.mockResolvedValue({
      profiles: [apiProfile(PK_A, 'alice'), apiProfile(PK_B, 'bob')]
    })

    renderProbe([PK_A, PK_B])

    await waitFor(() => {
      const out = JSON.parse(screen.getByTestId('out').textContent || '{}')
      expect(out[PK_A]).toBe('alice')
      expect(out[PK_B]).toBe('bob')
    })
    expect(apiPostMock).toHaveBeenCalledTimes(1)
    expect(apiPostMock).toHaveBeenCalledWith('/api/nostr/profiles', {
      pubkeys: expect.arrayContaining([PK_A, PK_B]),
      force: false
    })
  })

  it('serves from localStorage on a later mount without re-querying', async () => {
    apiPostMock.mockResolvedValue({ profiles: [apiProfile(PK_A, 'alice')] })

    const first = renderProbe([PK_A])
    await waitFor(() => {
      const out = JSON.parse(screen.getByTestId('out').textContent || '{}')
      expect(out[PK_A]).toBe('alice')
    })
    first.unmount()

    apiPostMock.mockClear()
    renderProbe([PK_A])

    await waitFor(() => {
      const out = JSON.parse(screen.getByTestId('out').textContent || '{}')
      expect(out[PK_A]).toBe('alice')
    })
    expect(apiPostMock).not.toHaveBeenCalled()
  })

  it('force-refreshes direct profile visits even with a fresh local cache', async () => {
    window.localStorage.setItem(
      'lawallet-nostr-profiles',
      JSON.stringify({
        [PK_A]: {
          pubkey: PK_A,
          npub: NPUB_A,
          name: 'cached',
          fetchedAt: Date.now()
        }
      })
    )
    apiPostMock.mockResolvedValue({ profiles: [apiProfile(PK_A, 'fresh')] })

    render(
      <NostrProfileProvider>
        <SingleProbe pubkey={PK_A} force />
      </NostrProfileProvider>
    )

    expect(screen.getByTestId('single').textContent).toBe('cached')
    await waitFor(() => {
      expect(screen.getByTestId('single').textContent).toBe('fresh')
    })
    expect(apiPostMock).toHaveBeenCalledWith('/api/nostr/profiles', {
      pubkeys: [PK_A],
      force: true
    })
  })

  it('throws when used outside the provider', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(() => render(<Probe pubkeys={[PK_A]} />)).toThrow(
      /must be used within a NostrProfileProvider/
    )
    spy.mockRestore()
  })

  it('normalizes npub responses back under the hex cache key', async () => {
    apiPostMock.mockResolvedValue({
      profiles: [
        { pubkey: PK_B, npub: NPUB_B, name: 'bob', fetchedAt: Date.now() }
      ]
    })

    renderProbe([NPUB_B])

    await waitFor(() => {
      const out = JSON.parse(screen.getByTestId('out').textContent || '{}')
      expect(out[NPUB_B]).toBe('bob')
    })
  })

  it('does not render the prior profile while a new identity is loading', async () => {
    let resolveBob!: (value: {
      profiles: ReturnType<typeof apiProfile>[]
    }) => void
    apiPostMock
      .mockResolvedValueOnce({ profiles: [apiProfile(PK_A, 'alice')] })
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveBob = resolve
          })
      )

    const view = render(
      <NostrProfileProvider>
        <SingleProbe pubkey={PK_A} />
      </NostrProfileProvider>
    )

    await waitFor(() => {
      expect(screen.getByTestId('single')).toHaveTextContent('alice')
    })

    view.rerender(
      <NostrProfileProvider>
        <SingleProbe pubkey={PK_B} />
      </NostrProfileProvider>
    )

    expect(screen.getByTestId('single')).toHaveTextContent('missing')
    expect(screen.getByTestId('single')).toHaveAttribute('data-loading', 'true')

    resolveBob({ profiles: [apiProfile(PK_B, 'bob')] })
    await waitFor(() => {
      expect(screen.getByTestId('single')).toHaveTextContent('bob')
    })
  })

  it('stops loading when the new identity has no profile', async () => {
    apiPostMock
      .mockResolvedValueOnce({ profiles: [apiProfile(PK_A, 'alice')] })
      .mockResolvedValueOnce({ profiles: [] })
    const probe = (pubkey: string) => (
      <NostrProfileProvider>
        <SingleProbe pubkey={pubkey} />
      </NostrProfileProvider>
    )
    const view = render(probe(PK_A))
    await screen.findByText('alice')

    view.rerender(probe(PK_B))

    await waitFor(() =>
      expect(screen.getByTestId('single')).toHaveAttribute(
        'data-loading',
        'false'
      )
    )
    expect(screen.getByTestId('single')).toHaveTextContent('missing')
  })

  it('keeps the UI stable when the profile API fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    apiPostMock.mockRejectedValue(new Error('database not ready'))

    renderProbe([PK_A])

    await waitFor(() => {
      expect(apiPostMock).toHaveBeenCalledTimes(1)
    })
    await waitFor(() => {
      expect(screen.getByTestId('out').getAttribute('data-loading')).toBe(
        'false'
      )
    })

    const out = JSON.parse(screen.getByTestId('out').textContent || '{}')
    expect(out[PK_A]).toBeNull()
    expect(warn).toHaveBeenCalledWith(
      'Failed to refresh Nostr profiles from server cache',
      expect.any(Error)
    )
    warn.mockRestore()
  })

  // Outside React: showing it must not be what renders the form again.
  let retried: Awaited<ReturnType<RetryProfileLookup>> | undefined

  /** Shows what a form gets, and saves a profile published at `createdAt`. */
  function FormProbe({ createdAt = 0 }: { createdAt?: number }) {
    const { profile, retryLookup, updateProfile } = useNostrProfile(PK_A)
    return (
      <>
        <div data-testid="form">
          {`${profile?.name ?? 'none'} ${profile?.createdAt} unread:${Boolean(retryLookup)}`}
        </div>
        <button
          onClick={async () => {
            retried = await retryLookup!()
          }}
        >
          retry
        </button>
        <button
          onClick={() =>
            updateProfile({ ...apiProfile(PK_A, 'published'), createdAt })
          }
        >
          publish
        </button>
      </>
    )
  }
  const renderForm = (createdAt?: number) =>
    render(
      <NostrProfileProvider>
        <FormProbe createdAt={createdAt} />
      </NostrProfileProvider>
    )

  it('tells a failed lookup from a user without a profile', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    apiPostMock.mockRejectedValueOnce(new Error('database not ready'))
    const failed = renderForm()
    await waitFor(() => expect(apiPostMock).toHaveBeenCalledTimes(1))
    await new Promise(resolve => setTimeout(resolve))
    expect(screen.getByTestId('form')).toHaveTextContent('unread:true')
    failed.unmount()

    apiPostMock.mockResolvedValueOnce({ profiles: [] })
    renderForm()
    await waitFor(() =>
      expect(screen.getByTestId('form')).toHaveTextContent('unread:false')
    )
    expect(screen.getByTestId('form')).toHaveTextContent('none')
  })

  it('looks a profile up again after a failed lookup', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    apiPostMock.mockRejectedValue(new Error('database not ready'))
    renderForm()
    await waitFor(() => expect(apiPostMock).toHaveBeenCalledTimes(1))
    const retry = () => screen.getByRole('button', { name: 'retry' }).click()

    retry()
    await waitFor(() =>
      expect(retried).toEqual({ profile: null, unread: true })
    )

    apiPostMock.mockResolvedValue({ profiles: [apiProfile(PK_A, 'alice')] })
    retry()
    // The form gets it too.
    await screen.findByText(/^alice/)
    expect(retried).toMatchObject({ profile: { name: 'alice' }, unread: false })
  })

  it('forgets what it looked up when the session ends', async () => {
    apiPostMock.mockResolvedValue({ profiles: [] })
    const view = renderForm()
    await waitFor(() =>
      expect(screen.getByTestId('form')).toHaveTextContent('unread:false')
    )

    clearNostrProfileCache()
    view.rerender(
      <NostrProfileProvider>
        <FormProbe />
      </NostrProfileProvider>
    )

    expect(screen.getByTestId('form')).toHaveTextContent('unread:true')
  })

  it('keeps the profile published here when the server still has the older one', async () => {
    const old = { ...apiProfile(PK_A, 'old'), createdAt: 100 }
    apiPostMock.mockResolvedValue({ profiles: [old] })
    const first = renderForm(200)
    await screen.findByText(/^old 100/)

    screen.getByRole('button', { name: 'publish' }).click()
    await waitFor(() => expect(apiPostMock).toHaveBeenCalledTimes(2))
    await new Promise(resolve => setTimeout(resolve))
    first.unmount()

    // Also after a reload.
    renderForm()
    expect(screen.getByTestId('form')).toHaveTextContent('published 200')
  })

  it('takes a newer profile from the server over the one published here', async () => {
    apiPostMock.mockResolvedValue({
      profiles: [{ ...apiProfile(PK_A, 'newer'), createdAt: 300 }]
    })
    renderForm(200)
    await screen.findByText(/^newer 300/)

    screen.getByRole('button', { name: 'publish' }).click()
    await waitFor(() => expect(apiPostMock).toHaveBeenCalledTimes(2))
    await new Promise(resolve => setTimeout(resolve))

    expect(
      JSON.parse(window.localStorage.getItem('lawallet-nostr-profiles')!)[PK_A]
    ).toMatchObject({ name: 'newer', createdAt: 300 })
  })

  it('asks again for a saved copy that has no date, showing it meanwhile', async () => {
    window.localStorage.setItem(
      'lawallet-nostr-profiles',
      JSON.stringify({ [PK_A]: apiProfile(PK_A, 'cached') })
    )
    apiPostMock.mockResolvedValue({
      profiles: [{ ...apiProfile(PK_A, 'cached'), createdAt: 100 }]
    })

    renderForm()

    expect(screen.getByTestId('form')).toHaveTextContent('cached undefined')
    await screen.findByText(/^cached 100/)
  })
})
