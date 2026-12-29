import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  PRF_SALT_HEX,
  derivePrfNsecHex,
  getPrfAssertion
} from '@/lib/client/passkey-prf'

// happy-dom ships no WebAuthn: `navigator.credentials` is the seam.
const get = vi.fn()

const hex = (bytes: ArrayBuffer | Uint8Array) =>
  Buffer.from(new Uint8Array(bytes as ArrayBuffer)).toString('hex')

/** What the browser hands back after a ceremony. */
function credential(
  prf: unknown,
  rawId: Uint8Array = new Uint8Array([0xfb, 0xff, 0xfe, 0x01])
) {
  return {
    rawId: rawId.buffer,
    getClientExtensionResults: () => (prf === undefined ? {} : { prf })
  }
}

const publicKeyOptions = () => get.mock.calls[0][0].publicKey

beforeEach(() => {
  get.mockReset()
  Object.defineProperty(navigator, 'credentials', {
    configurable: true,
    value: { get }
  })
})

afterEach(() => {
  Reflect.deleteProperty(navigator, 'credentials')
  vi.restoreAllMocks()
})

describe('getPrfAssertion', () => {
  it('evaluates the PRF with the frozen app salt, for this host, with user verification', async () => {
    get.mockResolvedValue(
      credential({ results: { first: new Uint8Array(32).fill(9).buffer } })
    )

    await getPrfAssertion()

    const options = publicKeyOptions()
    expect(hex(options.extensions.prf.eval.first)).toBe(PRF_SALT_HEX)
    expect(options.rpId).toBe(window.location.hostname)
    expect(options.userVerification).toBe('required')
    expect(options.challenge.byteLength).toBe(32)
  })

  it('runs a discoverable ceremony when no credential is pinned', async () => {
    get.mockResolvedValue(
      credential({ results: { first: new Uint8Array(32).buffer } })
    )

    await getPrfAssertion()

    expect(publicKeyOptions()).not.toHaveProperty('allowCredentials')
  })

  it('pins the ceremony to the given base64url credential id', async () => {
    get.mockResolvedValue(
      credential({ results: { first: new Uint8Array(32).buffer } })
    )

    // base64url of fb ff fe 01, with both URL-safe characters and no padding
    await getPrfAssertion('-__-AQ')

    const [allowed] = publicKeyOptions().allowCredentials
    expect(allowed.type).toBe('public-key')
    expect(hex(allowed.id)).toBe('fbfffe01')
  })

  it('returns the PRF output with the base64url id of the credential that produced it', async () => {
    const output = new Uint8Array(32).fill(9)
    get.mockResolvedValue(credential({ results: { first: output.buffer } }))

    const assertion = await getPrfAssertion()

    expect(hex(assertion.prfOutput)).toBe(hex(output))
    expect(assertion.credentialId).toBe('-__-AQ')
  })

  it('returns exactly the PRF bytes when the browser hands back a view into a larger buffer', async () => {
    const backing = new Uint8Array(64).fill(1)
    backing.fill(9, 16, 48)
    const view = new Uint8Array(backing.buffer, 16, 32)
    get.mockResolvedValue(credential({ results: { first: view } }))

    const assertion = await getPrfAssertion()

    expect(assertion.prfOutput).toBeInstanceOf(ArrayBuffer)
    expect(hex(assertion.prfOutput)).toBe('09'.repeat(32))
  })

  it.each([
    ['no prf extension result', undefined],
    ['a prf result without outputs', { enabled: true }],
    ['an empty results object', { results: {} }]
  ])(
    'throws PrfUnsupportedError when the authenticator returns %s',
    async (_label, prf) => {
      get.mockResolvedValue(credential(prf))

      await expect(getPrfAssertion()).rejects.toMatchObject({
        name: 'PrfUnsupportedError'
      })
    }
  )

  it('reports a ceremony that yields no credential as a cancellation', async () => {
    get.mockResolvedValue(null)

    await expect(getPrfAssertion()).rejects.toMatchObject({
      name: 'NotAllowedError'
    })
  })

  it('lets the browser error through when the user dismisses the prompt', async () => {
    const dismissed = new DOMException('Not allowed', 'NotAllowedError')
    get.mockRejectedValue(dismissed)

    await expect(getPrfAssertion()).rejects.toBe(dismissed)
  })

  it('writes the PRF output to no browser storage', async () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem')
    get.mockResolvedValue(
      credential({ results: { first: new Uint8Array(32).fill(9).buffer } })
    )

    await derivePrfNsecHex((await getPrfAssertion()).prfOutput)

    expect(setItem).not.toHaveBeenCalled()
  })

  it('refuses a PRF output that is not 32 bytes long', async () => {
    get.mockResolvedValue(
      credential({ results: { first: new ArrayBuffer(0) } })
    )

    const derive = async () =>
      derivePrfNsecHex((await getPrfAssertion()).prfOutput)

    await expect(derive()).rejects.toThrow()
  })
})
