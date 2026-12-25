import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { HttpResponse } from 'msw'
import { hashPayload } from 'nostr-tools/nip98'
import {
  captureRequests,
  installExtension,
  readNip98
} from '@/tests/helpers/api-docs'
import { Nip98Modal } from '@/app/api-docs/nip98-modal'

// The origin happy-dom serves the page from.
const ORIGIN = 'http://localhost:3000'
const BODY = '{"id":"card-1"}'

function renderModal(
  props: Partial<React.ComponentProps<typeof Nip98Modal>> = {}
) {
  const onClose = vi.fn()
  render(
    <Nip98Modal
      method="POST"
      path="/api/cards"
      serverUrl={ORIGIN}
      defaultBody={BODY}
      onClose={onClose}
      {...props}
    />
  )
  return onClose
}

const button = (name: string) => screen.getByRole('button', { name })

/** Waits for the extension to be connected, then signs. */
async function sign(user: ReturnType<typeof userEvent.setup>) {
  await screen.findByText(/Connected as/)
  await user.click(button('Sign'))
  const field = await screen.findByDisplayValue(/^Nostr /)
  return (field as HTMLTextAreaElement).value
}

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('Nip98Modal', () => {
  it('connects to the installed extension on opening and shows a shortened public key', async () => {
    const extension = installExtension()
    renderModal()

    const dialog = screen.getByRole('dialog', { name: 'Sign with NIP-07' })
    expect(await within(dialog).findByText(/Connected as/)).toHaveTextContent(
      `Connected as ${extension.pubkey.slice(0, 8)}…${extension.pubkey.slice(-8)}`
    )
    expect(within(dialog).getByText('POST')).toBeInTheDocument()
    expect(within(dialog).getByText('/api/cards')).toBeInTheDocument()
  })

  it('cannot sign or send without an extension, and says so when asked to connect', async () => {
    const user = userEvent.setup()
    const seen = captureRequests()
    renderModal()

    expect(button('Sign')).toBeDisabled()
    expect(button('Send request')).toBeDisabled()
    expect(button('Copy header')).toBeDisabled()

    await user.click(button('Connect browser extension'))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'No Nostr browser extension detected'
    )
    expect(button('Sign')).toBeDisabled()
    expect(button('Send request')).toBeDisabled()
    expect(seen).toEqual([])
  })

  it('stays disconnected and shows the refusal when the extension denies the public key', async () => {
    installExtension({
      getPublicKey: async () => {
        throw new Error('User rejected')
      }
    })
    const seen = captureRequests()
    renderModal()

    expect(await screen.findByRole('alert')).toHaveTextContent('User rejected')
    expect(button('Connect browser extension')).toBeEnabled()
    expect(button('Sign')).toBeDisabled()
    expect(seen).toEqual([])
  })

  it('signs for exactly this URL, method and body, sends nothing yet and stores nothing', async () => {
    const user = userEvent.setup()
    const extension = installExtension()
    const seen = captureRequests()
    renderModal()

    const header = await sign(user)

    expect(readNip98(header)).toMatchObject({
      pubkey: extension.pubkey,
      url: `${ORIGIN}/api/cards`,
      method: 'POST',
      payload: hashPayload({ id: 'card-1' })
    })
    expect(seen).toEqual([])
    expect(localStorage).toHaveLength(0)
    expect(sessionStorage).toHaveLength(0)
  })

  it('leaves the request unsent and shows the refusal when the extension declines to sign', async () => {
    const user = userEvent.setup()
    installExtension({
      signEvent: async () => {
        throw new Error('Signing denied')
      }
    })
    const seen = captureRequests()
    renderModal()
    await screen.findByText(/Connected as/)

    await user.click(button('Sign'))

    expect(await screen.findByRole('alert')).toHaveTextContent('Signing denied')
    expect(screen.queryByDisplayValue(/^Nostr /)).toBeNull()
    expect(button('Send request')).toBeDisabled()
    expect(seen).toEqual([])
  })

  it('sends the request with the authorization it just signed and shows the answer', async () => {
    const user = userEvent.setup()
    installExtension()
    const seen = captureRequests(() =>
      HttpResponse.json({ ok: true, id: 'card-1' })
    )
    renderModal()
    const header = await sign(user)

    await user.click(button('Send request'))

    expect(await screen.findByText('200 OK')).toBeInTheDocument()
    expect(seen).toEqual([
      {
        method: 'POST',
        url: `${ORIGIN}/api/cards`,
        authorization: header,
        body: BODY
      }
    ])
    expect(
      screen.getByDisplayValue(/"ok": true,\s+"id": "card-1"/)
    ).toBeInTheDocument()
  })

  it('shows the status and the raw text of a refused request', async () => {
    const user = userEvent.setup()
    installExtension()
    captureRequests(
      () =>
        new HttpResponse('Invalid NIP-98 event', {
          status: 401,
          statusText: 'Unauthorized'
        })
    )
    renderModal()
    await sign(user)

    await user.click(button('Send request'))

    expect(await screen.findByText('401 Unauthorized')).toBeInTheDocument()
    expect(screen.getByDisplayValue('Invalid NIP-98 event')).toBeInTheDocument()
  })

  it('shows an error and no response when the server cannot be reached', async () => {
    const user = userEvent.setup()
    installExtension()
    captureRequests(() => HttpResponse.error())
    renderModal()
    await sign(user)

    await user.click(button('Send request'))

    expect(await screen.findByRole('alert')).not.toBeEmptyDOMElement()
    expect(screen.queryByText(/^Response/)).toBeNull()
    expect(button('Send request')).toBeEnabled()
  })

  it('offers no body for a GET and signs and sends it without one', async () => {
    const user = userEvent.setup()
    installExtension()
    const seen = captureRequests(() => HttpResponse.json([]))
    renderModal({ method: 'GET', path: '/api/cards', defaultBody: undefined })

    expect(screen.queryByText('Body (JSON, optional)')).toBeNull()
    const header = await sign(user)
    await user.click(button('Send request'))

    await screen.findByText('200 OK')
    expect(readNip98(header)).toMatchObject({
      url: `${ORIGIN}/api/cards`,
      method: 'GET',
      payload: undefined
    })
    expect(seen).toEqual([
      {
        method: 'GET',
        url: `${ORIGIN}/api/cards`,
        authorization: header,
        body: ''
      }
    ])
  })

  it('signs and sends the body the user typed', async () => {
    const user = userEvent.setup()
    installExtension()
    const seen = captureRequests(() => HttpResponse.json({ ok: true }))
    renderModal()
    const field = screen.getByDisplayValue(BODY)

    await user.clear(field)
    await user.click(field)
    await user.paste('{"id":"card-2"}')
    const header = await sign(user)
    await user.click(button('Send request'))

    await screen.findByText('200 OK')
    expect(readNip98(header).payload).toBe(hashPayload({ id: 'card-2' }))
    expect(seen.map(r => r.body)).toEqual(['{"id":"card-2"}'])
  })

  it('does not send a body other than the one the authorization was signed for', async () => {
    const user = userEvent.setup()
    installExtension()
    const seen = captureRequests(() => HttpResponse.json({ ok: true }))
    renderModal()
    await sign(user)
    const field = screen.getByDisplayValue(BODY)

    await user.clear(field)
    await user.click(field)
    await user.paste('{"id":"card-3"}')
    expect(screen.queryByDisplayValue(/^Nostr /)).toBeNull()
    expect(button('Send request')).toBeDisabled()
    expect(seen).toEqual([])

    const header = await sign(user)
    await user.click(button('Send request'))
    await screen.findByText('200 OK')
    expect(readNip98(header).payload).toBe(hashPayload({ id: 'card-3' }))
    expect(seen.map(r => r.body)).toEqual(['{"id":"card-3"}'])
  })

  it('does not reuse a signed authorization for a second request', async () => {
    const user = userEvent.setup()
    const extension = installExtension()
    const seen = captureRequests(() => HttpResponse.json({ ok: true }))
    renderModal()
    await sign(user)

    await user.click(button('Send request'))
    await screen.findByText('200 OK')
    await user.click(button('Send request'))
    await waitFor(() => expect(button('Sign')).toBeEnabled())

    const sent = seen.map(r => r.authorization)
    expect(new Set(sent).size).toBe(sent.length)
    expect(extension.signEvent).toHaveBeenCalledTimes(sent.length)
  })

  it('drops a signature that arrives after the body changed', async () => {
    const user = userEvent.setup()
    let release: () => void = () => {}
    const gate = new Promise<void>(resolve => (release = resolve))
    const extension = installExtension()
    const signEvent = extension.signEvent.getMockImplementation()!
    extension.signEvent.mockImplementation(async event => {
      await gate
      return signEvent(event)
    })
    renderModal()
    await screen.findByText(/Connected as/)
    await user.click(button('Sign'))

    await user.type(screen.getByDisplayValue(BODY), ' ')
    release()

    await waitFor(() => expect(button('Sign')).toBeEnabled())
    expect(screen.queryByDisplayValue(/^Nostr /)).toBeNull()
    expect(button('Send request')).toBeDisabled()
  })

  it('cannot be sent twice while the request is in flight', async () => {
    const user = userEvent.setup()
    installExtension()
    let release: () => void = () => {}
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    const seen = captureRequests(async () => {
      await gate
      return HttpResponse.json({ ok: true })
    })
    renderModal()
    await sign(user)

    await user.click(button('Send request'))
    const busy = await screen.findByRole('button', { name: 'Sending…' })
    expect(busy).toBeDisabled()
    expect(button('Sign')).toBeDisabled()
    await user.click(busy)
    release()

    await screen.findByText('200 OK')
    expect(seen).toHaveLength(1)
  })

  it('copies the signed header to the clipboard on request', async () => {
    const user = userEvent.setup()
    installExtension()
    renderModal()
    const header = await sign(user)

    await user.click(button('Copy header'))

    await expect(navigator.clipboard.readText()).resolves.toBe(header)
  })

  it('closes on Escape, on the close button and on the backdrop, not on a click inside', async () => {
    const user = userEvent.setup()
    const onClose = renderModal()

    await user.click(screen.getByRole('heading', { name: 'Sign with NIP-07' }))
    expect(onClose).not.toHaveBeenCalled()

    await user.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalledTimes(1)

    await user.click(button('Close'))
    expect(onClose).toHaveBeenCalledTimes(2)

    await user.click(screen.getByRole('dialog'))
    expect(onClose).toHaveBeenCalledTimes(3)
  })
})
