import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { http, HttpResponse } from 'msw'
import { server } from '@/tests/mocks/server'

vi.mock('@simplewebauthn/browser', () => ({
  browserSupportsWebAuthn: vi.fn(() => true),
  startRegistration: vi.fn()
}))

vi.mock('@/lib/client/passkey-prf', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/client/passkey-prf')>()),
  getPrfAssertion: vi.fn()
}))

const sentry = vi.hoisted(() => ({ captureException: vi.fn() }))
vi.mock('@sentry/nextjs', () => sentry)

import { startRegistration } from '@simplewebauthn/browser'
import { derivePrfNsecHex, getPrfAssertion } from '@/lib/client/passkey-prf'
import {
  PasskeyError,
  authenticateWithPasskey,
  linkPasskey,
  registerPasskeyAccount,
  translatePasskeyError
} from '@/lib/client/passkey-api'

const OPTIONS = '/api/auth/passkey/registration/options'
const VERIFY = '/api/auth/passkey/registration/verify'

const PRF_OUTPUT = new Uint8Array(32).fill(9)

const REGISTRATION = {
  id: 'cred-id',
  rawId: 'cred-id',
  type: 'public-key',
  response: { attestationObject: 'att', clientDataJSON: 'cdj' },
  clientExtensionResults: { prf: { enabled: true } }
}

function named(name: string, message = 'boom') {
  const err = new Error(message)
  err.name = name
  return err
}

function serve(opts: { options?: () => Response; verify?: () => Response }) {
  const seen: { path: string; auth: string | null; raw: string }[] = []
  const record = async (request: Request) =>
    seen.push({
      path: new URL(request.url).pathname,
      auth: request.headers.get('authorization'),
      raw: await request.text()
    })
  server.use(
    http.post(OPTIONS, async ({ request }) => {
      await record(request)
      return (
        opts.options?.() ??
        HttpResponse.json({ options: { challenge: 'challenge-1' } })
      )
    }),
    http.post(VERIFY, async ({ request }) => {
      await record(request)
      return (
        opts.verify?.() ??
        HttpResponse.json({ pubkey: 'pk', credential: { id: 'cred-id' } })
      )
    })
  )
  return seen
}

beforeEach(() => {
  sentry.captureException.mockReset()
  vi.mocked(startRegistration).mockReset()
  vi.mocked(startRegistration).mockResolvedValue(REGISTRATION as never)
  vi.mocked(getPrfAssertion).mockReset()
  vi.mocked(getPrfAssertion).mockResolvedValue({
    prfOutput: PRF_OUTPUT.buffer,
    credentialId: 'cred-id'
  })
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('translatePasskeyError', () => {
  it.each([
    ['AbortError', 'cancelled'],
    ['InvalidStateError', 'duplicate'],
    ['SecurityError', 'security'],
    ['NotSupportedError', 'unsupported']
  ] as const)('maps a %s to the %s kind and keeps the cause', (name, kind) => {
    const cause = named(name)

    const translated = translatePasskeyError(cause)

    expect(translated).toBeInstanceOf(PasskeyError)
    expect(translated.kind).toBe(kind)
    expect(translated.cause).toBe(cause)
    expect(translated.fromServer).toBe(false)
  })

  it('maps a real DOMException the same way as a named Error', () => {
    expect(
      translatePasskeyError(new DOMException('nope', 'NotAllowedError')).kind
    ).toBe('cancelled')
  })

  it('keeps the message of an error it does not recognise', () => {
    const translated = translatePasskeyError(new TypeError('Failed to fetch'))

    expect(translated.kind).toBe('unknown')
    expect(translated.message).toBe('Failed to fetch')
  })

  it('gives a generic message to a thrown non-error', () => {
    const translated = translatePasskeyError('weird')

    expect(translated.kind).toBe('unknown')
    expect(translated.message).toBe('Passkey request failed')
  })
})

describe('registration ceremony failures', () => {
  it('never prompts the authenticator when the server refuses the options, and shows the server text', async () => {
    serve({
      options: () =>
        HttpResponse.json(
          { error: { message: 'Passkeys are disabled' } },
          { status: 403 }
        )
    })

    const err = await registerPasskeyAccount().catch(e => e)

    expect(err).toBeInstanceOf(PasskeyError)
    expect(err).toMatchObject({
      kind: 'unknown',
      message: 'Passkeys are disabled',
      fromServer: true
    })
    expect(startRegistration).not.toHaveBeenCalled()
    expect(getPrfAssertion).not.toHaveBeenCalled()
  })

  it('names the status when the server error is not JSON', async () => {
    serve({ options: () => new HttpResponse('Bad gateway', { status: 502 }) })

    await expect(registerPasskeyAccount()).rejects.toMatchObject({
      kind: 'unknown',
      message: 'Request failed (502)',
      fromServer: true
    })
  })

  it('does not mark a network failure as a server message', async () => {
    serve({ options: () => HttpResponse.error() })

    const err = await registerPasskeyAccount().catch(e => e)

    expect(err).toBeInstanceOf(PasskeyError)
    expect(err.kind).toBe('unknown')
    expect(err.fromServer).toBe(false)
    expect(startRegistration).not.toHaveBeenCalled()
  })

  it('registers nothing when the user cancels the follow-up PRF prompt', async () => {
    const seen = serve({})
    vi.mocked(getPrfAssertion).mockRejectedValue(named('NotAllowedError'))

    await expect(registerPasskeyAccount()).rejects.toMatchObject({
      kind: 'cancelled'
    })

    expect(seen.map(s => s.path)).toEqual([OPTIONS])
  })

  it('registers nothing when the provider cannot evaluate the PRF', async () => {
    const seen = serve({})
    vi.mocked(getPrfAssertion).mockRejectedValue(named('PrfUnsupportedError'))

    await expect(registerPasskeyAccount()).rejects.toMatchObject({
      kind: 'prf-unsupported'
    })

    expect(seen.map(s => s.path)).toEqual([OPTIONS])
  })

  it('accepts a PRF result at creation even when the provider reports prf.enabled=false', async () => {
    serve({})
    vi.mocked(startRegistration).mockResolvedValue({
      ...REGISTRATION,
      clientExtensionResults: {
        prf: { enabled: false, results: { first: PRF_OUTPUT } }
      }
    } as never)

    const identity = await registerPasskeyAccount()

    expect(identity.secretHex).toBe(await derivePrfNsecHex(PRF_OUTPUT))
    expect(getPrfAssertion).not.toHaveBeenCalled()
  })

  it('sends the label and the session token on both steps when adding a passkey', async () => {
    const seen = serve({})

    await linkPasskey('session-jwt', 'Work laptop')

    expect(seen.map(s => s.path)).toEqual([OPTIONS, VERIFY])
    for (const request of seen) {
      expect(request.auth).toBe('Bearer session-jwt')
      expect(JSON.parse(request.raw).label).toBe('Work laptop')
    }
  })

  it('sends the server a proof but never the derived key or the PRF output', async () => {
    const seen = serve({})

    const identity = await registerPasskeyAccount()

    expect(seen).toHaveLength(2)
    for (const request of seen) {
      expect(request.raw).not.toContain(identity.secretHex)
      expect(request.raw).not.toContain(identity.nsec)
      expect(request.raw).not.toContain(Buffer.from(PRF_OUTPUT).toString('hex'))
      expect(request.raw).not.toContain(
        Buffer.from(PRF_OUTPUT).toString('base64')
      )
    }
  })

  it('surfaces a 409 from the link verify as a duplicate with the server text', async () => {
    serve({
      verify: () =>
        HttpResponse.json(
          { error: { message: 'This key belongs to another account' } },
          { status: 409 }
        )
    })

    await expect(linkPasskey('session-jwt')).rejects.toMatchObject({
      kind: 'duplicate',
      message: 'This key belongs to another account',
      fromServer: true
    })
  })
})

describe('failure reporting', () => {
  it('reports nothing to Sentry when no DSN is configured', async () => {
    vi.mocked(getPrfAssertion).mockRejectedValue(named('SecurityError'))

    await expect(authenticateWithPasskey()).rejects.toMatchObject({
      kind: 'security'
    })
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(sentry.captureException).not.toHaveBeenCalled()
  })

  it('reports a cancelled prompt at info level, tagged with the phase and step', async () => {
    vi.stubEnv('NEXT_PUBLIC_SENTRY_DSN', 'https://key@sentry.test/1')
    const cause = named('NotAllowedError')
    vi.mocked(getPrfAssertion).mockRejectedValue(cause)

    await expect(authenticateWithPasskey()).rejects.toMatchObject({
      kind: 'cancelled'
    })

    await vi.waitFor(() =>
      expect(sentry.captureException).toHaveBeenCalledOnce()
    )
    const [reported, context] = sentry.captureException.mock.calls[0]
    expect(reported).toBe(cause)
    expect(context.level).toBe('info')
    expect(context.tags).toMatchObject({
      'passkey.phase': 'authenticate',
      'passkey.kind': 'cancelled',
      'passkey.step': 'prf-eval',
      'passkey.error': 'NotAllowedError'
    })
  })

  it('reports a server refusal as an error without any key material', async () => {
    vi.stubEnv('NEXT_PUBLIC_SENTRY_DSN', 'https://key@sentry.test/1')
    serve({
      verify: () =>
        HttpResponse.json({ error: { message: 'Bad proof' } }, { status: 400 })
    })

    const err = await registerPasskeyAccount().catch(e => e)

    await vi.waitFor(() =>
      expect(sentry.captureException).toHaveBeenCalledOnce()
    )
    const [reported, context] = sentry.captureException.mock.calls[0]
    expect(reported).toBe(err)
    expect(context.level).toBe('error')
    expect(context.tags).toMatchObject({
      'passkey.phase': 'register',
      'passkey.step': 'verify'
    })
    const sent = JSON.stringify([reported.message, context])
    expect(sent).not.toContain(await derivePrfNsecHex(PRF_OUTPUT))
    expect(sent).not.toContain(Buffer.from(PRF_OUTPUT).toString('hex'))
  })

  it('still rejects with the passkey error when Sentry itself fails', async () => {
    vi.stubEnv('NEXT_PUBLIC_SENTRY_DSN', 'https://key@sentry.test/1')
    sentry.captureException.mockImplementation(() => {
      throw new Error('sentry down')
    })
    vi.mocked(getPrfAssertion).mockRejectedValue(named('NotSupportedError'))

    await expect(authenticateWithPasskey()).rejects.toMatchObject({
      kind: 'unsupported'
    })
    await vi.waitFor(() => expect(sentry.captureException).toHaveBeenCalled())
  })
})
