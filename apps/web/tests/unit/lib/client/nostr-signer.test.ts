import { beforeEach, describe, expect, it, vi } from 'vitest'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'

const mocks = vi.hoisted(() => {
  const close = vi.fn()
  const state: {
    onevent?: (event: {
      content: string
      pubkey: string
    }) => void | Promise<void>
    onclose?: () => void
  } = {}
  const decrypt = { plaintext: '' }
  const poolClose = vi.fn()
  const publish = vi.fn()
  // Runs inside the encryption, where a request can be overtaken by a close.
  const encrypt = vi.fn()
  return { close, state, decrypt, poolClose, publish, encrypt }
})

vi.mock('nostr-tools', async importOriginal => {
  const original = await importOriginal<typeof import('nostr-tools')>()
  return {
    ...original,
    SimplePool: class {
      subscribe(
        _relays: string[],
        _filter: unknown,
        handlers: {
          onevent: (event: { content: string; pubkey: string }) => void
          onclose?: () => void
        }
      ) {
        mocks.state.onevent = handlers.onevent
        mocks.state.onclose = handlers.onclose
        return { close: mocks.close }
      }
      // The signer never acknowledges: a connect stays pending.
      publish() {
        mocks.publish()
        return [new Promise(() => {})]
      }
      close(relays: string[]) {
        mocks.poolClose(relays)
      }
    }
  }
})

vi.mock('nostr-tools/nip44', async importOriginal => {
  const original = await importOriginal<typeof import('nostr-tools/nip44')>()
  return {
    ...original,
    v2: {
      ...original.v2,
      utils: {
        ...original.v2.utils,
        getConversationKey: () => new Uint8Array(32)
      },
      decrypt: () => mocks.decrypt.plaintext,
      encrypt: (plaintext: string) => {
        mocks.encrypt(plaintext)
        return plaintext
      }
    }
  }
})

import {
  createBunkerSigner,
  createNostrConnectSigner
} from '@/lib/client/nostr-signer'

async function startConnect(opts: { timeout: number; signal: AbortSignal }) {
  let uri = ''
  const pending = createNostrConnectSigner({
    ...opts,
    relays: ['wss://relay.test'],
    onURI: generated => {
      uri = generated
    }
  })
  await vi.waitFor(() => {
    expect(uri).not.toBe('')
    expect(mocks.state.onevent).toEqual(expect.any(Function))
  })
  return { uri, pending }
}

describe('createNostrConnectSigner', () => {
  beforeEach(() => {
    mocks.close.mockReset()
    mocks.state.onevent = undefined
    mocks.state.onclose = undefined
    mocks.decrypt.plaintext = ''
  })

  it('times out even when an AbortSignal is also provided', async () => {
    const controller = new AbortController()

    await expect(
      createNostrConnectSigner({
        timeout: 40,
        signal: controller.signal,
        relays: ['wss://relay.test']
      })
    ).rejects.toThrow('Connection timed out')

    expect(mocks.close).toHaveBeenCalled()
  })

  it('aborts while waiting and does not later time out', async () => {
    const controller = new AbortController()
    const started = Date.now()

    const { pending } = await startConnect({
      timeout: 5_000,
      signal: controller.signal
    })

    controller.abort()

    await expect(pending).rejects.toThrow('Connection aborted')
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(mocks.close).toHaveBeenCalled()
  })

  it('does not connect again when aborted while the answer is decrypted', async () => {
    const controller = new AbortController()
    const { uri, pending } = await startConnect({
      timeout: 5_000,
      signal: controller.signal
    })
    const rejected = expect(pending).rejects.toThrow('Connection aborted')
    const subscribed = mocks.state.onevent
    const secret = new URL(uri).searchParams.get('secret')
    mocks.decrypt.plaintext = JSON.stringify({ result: secret })

    const answered = subscribed!({ content: '', pubkey: 'ab'.repeat(32) })
    controller.abort()

    await rejected
    await answered
    expect(mocks.state.onevent).toBe(subscribed)
  })

  it('rejects immediately when the signal is already aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    const started = Date.now()

    await expect(
      createNostrConnectSigner({
        timeout: 5_000,
        signal: controller.signal,
        relays: ['wss://relay.test']
      })
    ).rejects.toThrow('Connection aborted')

    expect(Date.now() - started).toBeLessThan(1_000)
    expect(mocks.close).toHaveBeenCalled()
  })

  it('clears the timeout after a successful connect', async () => {
    const controller = new AbortController()
    const remotePubkey = getPublicKey(generateSecretKey())

    const { uri, pending } = await startConnect({
      timeout: 1_000,
      signal: controller.signal
    })

    const secret = new URL(uri).searchParams.get('secret')
    mocks.decrypt.plaintext = JSON.stringify({ result: secret })

    await mocks.state.onevent?.({
      content: 'ciphertext',
      pubkey: remotePubkey
    })

    await expect(pending).resolves.toMatchObject({
      getPublicKey: expect.any(Function)
    })

    await new Promise(resolve => setTimeout(resolve, 150))
    expect(mocks.close).toHaveBeenCalled()
  })

  it('times out when no AbortSignal is provided', async () => {
    await expect(
      createNostrConnectSigner({
        timeout: 40,
        relays: ['wss://relay.test']
      })
    ).rejects.toThrow('Connection timed out')

    expect(mocks.close).toHaveBeenCalled()
  })

  it('rejects when the relay subscription closes before connection', async () => {
    const controller = new AbortController()
    const { pending } = await startConnect({
      timeout: 5_000,
      signal: controller.signal
    })

    mocks.state.onclose?.()

    await expect(pending).rejects.toThrow(
      'Subscription closed before connection was established'
    )
  })
})

describe('createBunkerSigner', () => {
  const BUNKER_URL = `bunker://${'ab'.repeat(32)}?relay=wss://relay.test`

  beforeEach(() => {
    mocks.close.mockReset()
    mocks.poolClose.mockReset()
    mocks.publish.mockReset()
    mocks.encrypt.mockReset()
    mocks.state.onevent = undefined
  })

  it('stops connecting when aborted, and closes the relay connections', async () => {
    const controller = new AbortController()
    const started = Date.now()
    const pending = createBunkerSigner(BUNKER_URL, {
      timeout: 5_000,
      signal: controller.signal
    })
    await vi.waitFor(() =>
      expect(mocks.state.onevent).toEqual(expect.any(Function))
    )

    controller.abort()

    await expect(pending).rejects.toThrow('Connection aborted')
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(mocks.close).toHaveBeenCalled()
    expect(mocks.poolClose).toHaveBeenCalledWith(['wss://relay.test'])
  })

  it('opens nothing when it was aborted before the relay client loaded', async () => {
    const controller = new AbortController()
    controller.abort()

    await expect(
      createBunkerSigner(BUNKER_URL, { signal: controller.signal })
    ).rejects.toThrow('Connection aborted')
    // Let the connect that was already started run on.
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(mocks.state.onevent).toBeUndefined()
  })

  it('closes the relay connections when the signer never answers', async () => {
    await expect(
      createBunkerSigner(BUNKER_URL, { timeout: 40 })
    ).rejects.toThrow('Bunker connection timed out')
    expect(mocks.poolClose).toHaveBeenCalledWith(['wss://relay.test'])
  })

  it('does not publish a connect that was cancelled while it was encrypted', async () => {
    const controller = new AbortController()
    mocks.encrypt.mockImplementation(() => controller.abort())

    await expect(
      createBunkerSigner(`${BUNKER_URL}&secret=once`, {
        signal: controller.signal
      })
    ).rejects.toThrow('Connection aborted')
    await new Promise(resolve => setTimeout(resolve, 20))

    expect(mocks.encrypt).toHaveBeenCalledTimes(1)
    expect(mocks.publish).not.toHaveBeenCalled()
  })

  it('rejects the requests that wait for an answer when it is closed', async () => {
    mocks.encrypt.mockImplementation(plaintext => {
      const { id, method } = JSON.parse(plaintext)
      if (method !== 'connect') return
      setTimeout(() => {
        mocks.decrypt.plaintext = JSON.stringify({ id, result: 'ack' })
        void mocks.state.onevent!({ content: '', pubkey: 'ab'.repeat(32) })
      })
    })
    const signer = await createBunkerSigner(BUNKER_URL)
    const signing = signer.signEvent({
      kind: 1,
      content: '',
      tags: [],
      created_at: 0
    })
    const rejected = expect(signing).rejects.toThrow('Signer is closed')
    await vi.waitFor(() => expect(mocks.publish).toHaveBeenCalledTimes(2))

    await signer.close()

    await rejected
    expect(mocks.poolClose).toHaveBeenCalledWith(['wss://relay.test'])
    await expect(signer.getPublicKey()).rejects.toThrow()
  })
})
