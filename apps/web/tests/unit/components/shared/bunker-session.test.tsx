import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useEffect } from 'react'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { NostrSigner } from '@nostrify/nostrify'
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  type Event
} from 'nostr-tools/pure'
import * as nip44 from 'nostr-tools/nip44'

// The real signer and the real relay pool, over a socket that never leaves
// this file: a mocked signer cannot tell an open connection from a closed one.
const relay = vi.hoisted(() => {
  type Send = (message: unknown[]) => void
  const state = {
    sockets: [] as { readyState: number }[],
    onEvent: (() => {}) as (event: unknown, reply: Send) => void
  }

  class MemorySocket {
    static CONNECTING = 0
    static OPEN = 1
    static CLOSING = 2
    static CLOSED = 3
    readyState = 0
    onopen?: () => void
    onclose?: (event: object) => void
    onmessage?: (event: { data: string }) => void
    private subs: string[] = []

    constructor() {
      state.sockets.push(this)
      setTimeout(() => {
        if (this.readyState !== 0) return
        this.readyState = 1
        this.onopen?.()
      })
    }

    private deliver(message: unknown[]) {
      setTimeout(() => {
        if (this.readyState !== 1) return
        this.onmessage?.({ data: JSON.stringify(message) })
      })
    }

    send(data: string) {
      const [type, payload] = JSON.parse(data)
      if (type === 'REQ') {
        this.subs.push(payload)
        this.deliver(['EOSE', payload])
      } else if (type === 'CLOSE') {
        this.subs = this.subs.filter(id => id !== payload)
      } else if (type === 'EVENT') {
        this.deliver(['OK', payload.id, true, ''])
        state.onEvent(payload, message =>
          this.subs.forEach(id => this.deliver(['EVENT', id, ...message]))
        )
      }
    }

    close() {
      if (this.readyState >= 2) return
      this.readyState = 3
      setTimeout(() => this.onclose?.({}))
    }
  }

  // Before nostr-tools loads: it keeps the constructor it finds then.
  vi.stubGlobal('WebSocket', MemorySocket)
  return state
})

vi.mock('@/lib/client/auth-api', () => ({
  validateJwt: vi.fn(async () => ({
    valid: true,
    pubkey: 'f'.repeat(64),
    role: 'USER',
    permissions: [],
    issuedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 86_400_000).toISOString()
  })),
  // As the real one: the signer signs the sign-in request.
  exchangeNip98ForJwt: vi.fn(async (signer: NostrSigner) => {
    await signer.signEvent(NOTE)
    return { token: 'tok' }
  })
}))

import {
  AuthProvider,
  useAuth,
  type AuthContextValue
} from '@/components/admin/auth-context'
import { NostrConnectForm } from '@/components/shared/nostr-connect-form'
import { createNostrConnectSigner } from '@/lib/client/nostr-signer'

const NOTE = { kind: 1, content: 'hi', tags: [], created_at: 1 }
const userKey = generateSecretKey()
const USER = getPublicKey(userKey)
const BUNKER_URL = `bunker://${USER}?relay=wss://relay.test`

/** The remote signer. It approves everything, except while `silent`. */
let silent = false
function answer(raw: unknown, reply: (message: unknown[]) => void) {
  if (silent) return
  const event = raw as Event
  const key = nip44.v2.utils.getConversationKey(userKey, event.pubkey)
  const { id, method, params } = JSON.parse(
    nip44.v2.decrypt(event.content, key)
  )
  const result =
    method === 'sign_event'
      ? JSON.stringify(finalizeEvent(JSON.parse(params[0]), userKey))
      : method === 'get_public_key'
        ? USER
        : 'ack'
  reply([
    finalizeEvent(
      {
        kind: 24133,
        content: nip44.v2.encrypt(JSON.stringify({ id, result }), key),
        tags: [['p', event.pubkey]],
        created_at: Math.floor(Date.now() / 1000)
      },
      userKey
    )
  ])
}

const openSockets = () => relay.sockets.filter(s => s.readyState < 2).length

const held: { ctx: AuthContextValue | null } = { ctx: null }

/** The login screen: the form is there until the session starts. */
function Screen() {
  const auth = useAuth()
  useEffect(() => {
    held.ctx = auth
  })
  if (auth.status === 'unauthenticated') return <NostrConnectForm />
  return <p>{auth.status}</p>
}

const renderApp = () =>
  render(
    <AuthProvider>
      <Screen />
    </AuthProvider>
  )

async function pasteBunkerUrl(submit: string) {
  const user = userEvent.setup()
  await user.click(await screen.findByRole('tab', { name: /bunker/i }))
  await user.click(screen.getByRole('button', { name: /paste url/i }))
  await user.type(screen.getByLabelText('Bunker URL'), BUNKER_URL)
  await user.click(screen.getByRole('button', { name: submit }))
}

beforeEach(() => {
  localStorage.clear()
  silent = false
  relay.sockets = []
  relay.onEvent = answer
  held.ctx = null
})

describe('a session that signs with a pasted bunker URL', () => {
  it('still signs after the login form is gone', async () => {
    renderApp()
    await pasteBunkerUrl('Login')
    await screen.findByText('authenticated')
    expect(screen.queryByLabelText('Bunker URL')).toBeNull()

    const signer = await held.ctx!.requestSigner()

    await expect(signer.signEvent(NOTE)).resolves.toMatchObject({
      pubkey: USER
    })
    expect(openSockets()).toBe(1)
  })

  it('still signs after the unlock dialog is gone', async () => {
    localStorage.setItem('lawallet-jwt', 'tok')
    renderApp()
    await screen.findByText('authenticated')

    let unlocked!: Promise<NostrSigner>
    act(() => {
      unlocked = held.ctx!.requestSigner()
    })
    await pasteBunkerUrl('Unlock')
    const signer = await unlocked
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    await expect(signer.signEvent(NOTE)).resolves.toMatchObject({
      pubkey: USER
    })
    expect(openSockets()).toBe(1)
  })

  it('leaves no connection when the form goes away before it connected', async () => {
    silent = true
    const { unmount } = renderApp()
    await pasteBunkerUrl('Login')
    await waitFor(() => expect(openSockets()).toBe(1))

    unmount()

    await waitFor(() => expect(openSockets()).toBe(0))
    expect(localStorage.getItem('lawallet-jwt')).toBeNull()
  })
})

describe('a QR code nobody scans', () => {
  const start = (opts: { timeout: number; signal?: AbortSignal }) =>
    createNostrConnectSigner({ ...opts, relays: ['wss://relay.test'] })

  it('leaves no relay connection when it is abandoned', async () => {
    const controller = new AbortController()
    const pending = start({ timeout: 5_000, signal: controller.signal })
    const rejected = expect(pending).rejects.toThrow('Connection aborted')
    await vi.waitFor(() => expect(relay.sockets[0]?.readyState).toBe(1))

    controller.abort()

    await rejected
    expect(openSockets()).toBe(0)
  })

  it('leaves no relay connection when it times out', async () => {
    await expect(start({ timeout: 40 })).rejects.toThrow('Connection timed out')
    expect(relay.sockets).toHaveLength(1)
    expect(openSockets()).toBe(0)
  })
})
