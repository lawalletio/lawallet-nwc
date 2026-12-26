import { describe, it, expect, vi } from 'vitest'
const mocks = vi.hoisted(() => ({
  ready: vi.fn(),
  close: vi.fn(),
  getPublicKey: vi.fn(async () => '11'.repeat(32)),
  signEvent: vi.fn(),
  nip04Encrypt: vi.fn(async () => 'nip04-out'),
  nip04Decrypt: vi.fn(async () => 'nip04-in'),
  nip44Encrypt: vi.fn(async () => 'nip44-out'),
  nip44Decrypt: vi.fn(async () => 'nip44-in')
}))
vi.mock('nostr-wot-sdk/signers', () => ({
  NosskeyIframeSigner: class {
    ready = mocks.ready
    close = mocks.close
    getPublicKey = mocks.getPublicKey
    signEvent = mocks.signEvent
    nip04Encrypt = mocks.nip04Encrypt
    nip04Decrypt = mocks.nip04Decrypt
    nip44Encrypt = mocks.nip44Encrypt
    nip44Decrypt = mocks.nip44Decrypt
  }
}))
import {
  createPasskeyProviderSigner,
  closePasskeyProviderSigner
} from '@/lib/client/passkey-provider'
describe('provider signer lifecycle', () => {
  it('does not open a provider when already cancelled', async () => {
    const c = new AbortController()
    c.abort()
    await expect(
      createPasskeyProviderSigner('https://provider.example', c.signal)
    ).rejects.toThrow()
  })
  it('closes the provider on initialization failure', async () => {
    mocks.ready.mockRejectedValueOnce(new Error('timeout'))
    await expect(
      createPasskeyProviderSigner('https://provider.example')
    ).rejects.toThrow('timeout')
    expect(mocks.close).toHaveBeenCalled()
  })
  it('disposes a successful adapter idempotently', async () => {
    mocks.ready.mockResolvedValue(undefined)
    mocks.close.mockClear()
    const signer = await createPasskeyProviderSigner('https://provider.example')
    expect(await signer.getPublicKey()).toBe('11'.repeat(32))
    closePasskeyProviderSigner(signer)
    closePasskeyProviderSigner(signer)
    expect(mocks.close).toHaveBeenCalledTimes(1)
  })
  it('closes the provider when sign-in is cancelled while it is open', async () => {
    mocks.ready.mockResolvedValue(undefined)
    mocks.close.mockClear()
    const attempt = new AbortController()
    await createPasskeyProviderSigner(
      'https://provider.example',
      attempt.signal
    )
    attempt.abort()
    expect(mocks.close).toHaveBeenCalledTimes(1)
  })
  it('asks the provider to sign and to encrypt, each with its own method', async () => {
    mocks.ready.mockResolvedValue(undefined)
    const signed = { id: 'event' }
    mocks.signEvent.mockResolvedValue(signed)
    const signer = await createPasskeyProviderSigner('https://provider.example')
    const event = { kind: 1, content: '', tags: [], created_at: 1 }
    expect(await signer.signEvent(event)).toBe(signed)
    expect(mocks.signEvent).toHaveBeenCalledWith(event)
    const peer = '22'.repeat(32)
    expect([
      await signer.nip04!.encrypt(peer, 'a'),
      await signer.nip04!.decrypt(peer, 'b'),
      await signer.nip44!.encrypt(peer, 'c'),
      await signer.nip44!.decrypt(peer, 'd')
    ]).toEqual(['nip04-out', 'nip04-in', 'nip44-out', 'nip44-in'])
    expect(mocks.nip44Decrypt).toHaveBeenCalledWith(peer, 'd')
  })
})
