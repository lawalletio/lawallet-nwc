import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { HttpResponse } from 'msw'
import { hashPayload } from 'nostr-tools/nip98'
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey
} from 'nostr-tools/pure'
import { settle } from '@/tests/helpers/client-hooks'
import {
  captureRequests,
  installExtension,
  readNip98
} from '@/tests/helpers/api-docs'
import {
  Nip07Connect,
  type Nip07Connection
} from '@/app/api-docs/nip07-connect'

const SERVER = 'https://api.community.test'
const JWT = 'eyJhbGciOiJIUzI1NiJ9.minted-for-community.signature'
const CONNECT = 'Connect with extension (NIP-07)'

function renderConnect(
  serverUrl = SERVER,
  connection: Nip07Connection | null = null
) {
  const onChange = vi.fn<(next: Nip07Connection | null) => void>()
  render(
    <Nip07Connect
      serverUrl={serverUrl}
      connection={connection}
      onChange={onChange}
    />
  )
  return onChange
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('Nip07Connect', () => {
  it('mints the session at the selected server only, with an authorization signed for that exact URL and method', async () => {
    const user = userEvent.setup()
    const extension = installExtension()
    const seen = captureRequests(() => HttpResponse.json({ token: JWT }))
    const onChange = renderConnect()

    await user.click(screen.getByRole('button', { name: CONNECT }))

    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1))
    expect(seen.map(r => `${r.method} ${r.url}`)).toEqual([
      `POST ${SERVER}/api/jwt`
    ])
    expect(JSON.parse(seen[0].body)).toEqual({ expiresIn: '24h' })
    expect(readNip98(seen[0].authorization)).toMatchObject({
      pubkey: extension.pubkey,
      url: `${SERVER}/api/jwt`,
      method: 'POST',
      payload: hashPayload({ expiresIn: '24h' })
    })
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        pubkey: extension.pubkey,
        jwt: JWT,
        jwtServerUrl: SERVER
      })
    )
  })

  it('calls /api/jwt once on a server URL written with a trailing slash', async () => {
    const user = userEvent.setup()
    installExtension()
    const seen = captureRequests(() => HttpResponse.json({ token: JWT }))
    const onChange = renderConnect(`${SERVER}/`)

    await user.click(screen.getByRole('button', { name: CONNECT }))

    await waitFor(() => expect(onChange).toHaveBeenCalled())
    expect(seen.map(r => r.url)).toEqual([`${SERVER}/api/jwt`])
    expect(readNip98(seen[0].authorization).url).toBe(`${SERVER}/api/jwt`)
  })

  it('sends nothing and says why when no browser extension is installed', async () => {
    const user = userEvent.setup()
    const seen = captureRequests()
    const onChange = renderConnect()

    await user.click(screen.getByRole('button', { name: CONNECT }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'No Nostr browser extension detected'
    )
    expect(seen).toEqual([])
    expect(onChange).not.toHaveBeenCalled()
  })

  it('sends nothing and shows the refusal when the extension denies the public key', async () => {
    const user = userEvent.setup()
    installExtension({
      getPublicKey: async () => {
        throw new Error('User rejected')
      }
    })
    const seen = captureRequests()
    const onChange = renderConnect()

    await user.click(screen.getByRole('button', { name: CONNECT }))

    expect(await screen.findByRole('alert')).toHaveTextContent('User rejected')
    expect(seen).toEqual([])
    expect(onChange).not.toHaveBeenCalled()
  })

  it('sends nothing and shows the refusal when the extension declines to sign', async () => {
    const user = userEvent.setup()
    installExtension({
      signEvent: async () => {
        throw new Error('Signing denied')
      }
    })
    const seen = captureRequests()
    const onChange = renderConnect()

    await user.click(screen.getByRole('button', { name: CONNECT }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Signing denied')
    expect(seen).toEqual([])
    expect(onChange).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: CONNECT })).toBeEnabled()
  })

  it('stays disconnected and shows the status when the server refuses the login', async () => {
    const user = userEvent.setup()
    installExtension()
    captureRequests(
      () => new HttpResponse(`denied ${'x'.repeat(400)}`, { status: 401 })
    )
    const onChange = renderConnect()

    await user.click(screen.getByRole('button', { name: CONNECT }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('/api/jwt returned 401: denied xxx')
    // A long error page is cut, not poured into the header.
    expect(alert.textContent!.length).toBeLessThan(260)
    expect(onChange).not.toHaveBeenCalled()
  })

  it('stays disconnected when the server answers without a token', async () => {
    const user = userEvent.setup()
    installExtension()
    captureRequests(() => HttpResponse.json({ ok: true }))
    const onChange = renderConnect()

    await user.click(screen.getByRole('button', { name: CONNECT }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'JWT response missing `token`'
    )
    expect(onChange).not.toHaveBeenCalled()
  })

  it('cannot be submitted twice while the login is in flight', async () => {
    const user = userEvent.setup()
    installExtension()
    let release: () => void = () => {}
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    const seen = captureRequests(async () => {
      await gate
      return HttpResponse.json({ token: JWT })
    })
    const onChange = renderConnect()

    await user.click(screen.getByRole('button', { name: CONNECT }))
    const busy = await screen.findByRole('button', { name: 'Connecting…' })
    expect(busy).toBeDisabled()
    await user.click(busy)
    await waitFor(() => expect(seen).toHaveLength(1))
    release()

    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1))
    expect(seen).toHaveLength(1)
  })

  it.each(['getPublicKey', 'signEvent'] as const)(
    'stops when the page leaves the server while the extension is asked for %s',
    async step => {
      const user = userEvent.setup()
      let approve!: () => void
      const approval = new Promise<void>(resolve => (approve = resolve))
      const secretKey = generateSecretKey()
      const pubkey = getPublicKey(secretKey)
      const extension = installExtension({
        getPublicKey: async () => {
          if (step === 'getPublicKey') await approval
          return pubkey
        },
        signEvent: async event => {
          await approval
          return finalizeEvent(event, secretKey)
        }
      })
      const seen = captureRequests(() => HttpResponse.json({ token: JWT }))
      const onChange = vi.fn<(next: Nip07Connection | null) => void>()
      const { unmount } = render(
        <Nip07Connect
          serverUrl={SERVER}
          connection={null}
          onChange={onChange}
        />
      )
      await user.click(screen.getByRole('button', { name: CONNECT }))
      await waitFor(() => expect(extension[step]).toHaveBeenCalled())
      const signatures = extension.signEvent.mock.calls.length

      unmount()
      approve()
      await settle(60)

      expect(extension.signEvent).toHaveBeenCalledTimes(signatures)
      expect(seen).toEqual([])
      expect(onChange).not.toHaveBeenCalled()
    }
  )

  it('cannot connect before a server is selected', async () => {
    const user = userEvent.setup()
    installExtension()
    const seen = captureRequests()
    const onChange = renderConnect('')

    const button = screen.getByRole('button', { name: CONNECT })
    expect(button).toBeDisabled()
    await user.click(button)

    expect(seen).toEqual([])
    expect(onChange).not.toHaveBeenCalled()
  })

  it('shows who is connected without printing the session token, and disconnects on request', async () => {
    const user = userEvent.setup()
    const extension = installExtension()
    const pubkey = extension.pubkey
    const onChange = renderConnect(SERVER, {
      signer: { getPublicKey: vi.fn(), signEvent: vi.fn() },
      pubkey,
      jwt: JWT,
      jwtServerUrl: SERVER
    })

    expect(
      screen.getByText(`${pubkey.slice(0, 8)}…${pubkey.slice(-4)}`)
    ).toBeInTheDocument()
    expect(screen.getByTitle(`Connected as ${pubkey}`)).toBeInTheDocument()
    expect(document.body.innerHTML).not.toContain(JWT)
    expect(screen.queryByRole('button', { name: CONNECT })).toBeNull()

    await user.click(
      screen.getByRole('button', { name: 'Disconnect Nostr extension' })
    )

    expect(onChange).toHaveBeenCalledWith(null)
  })
})
