// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  generateSecretKey,
  getPublicKey,
  finalizeEvent
} from 'nostr-tools/pure'
import { createNextRequest } from '@/tests/helpers/api-helpers'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'

vi.mock('@/lib/config', () => ({
  getConfig: vi.fn(() => ({
    jwt: { secret: 'a'.repeat(48), enabled: true },
    keyVault: { secret: 'b'.repeat(48), enabled: true },
    maintenance: { enabled: false },
    rateLimit: { enabled: false },
    requestLimits: { maxJsonSize: 102400, maxBodySize: 1048576 },
    android: {
      packageName: 'io.lawallet.wallet',
      certFingerprints: [
        '14:6D:E9:83:C5:73:06:50:D8:EE:B9:95:2F:34:FC:64:16:A0:83:42:E6:1D:BE:A8:8A:04:96:B2:3F:CF:44:E5'
      ]
    },
    isDevelopment: false,
    isTest: true
  }))
}))

const { captureException } = vi.hoisted(() => ({ captureException: vi.fn() }))
vi.mock('@sentry/nextjs', () => ({ captureException }))

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  withRequestLogging: (fn: any) => fn,
  getCurrentReqId: vi.fn(() => undefined)
}))

vi.mock('@/lib/middleware/request-limits', () => ({
  checkRequestLimits: vi.fn()
}))

vi.mock('@/lib/middleware/rate-limit', () => ({
  rateLimit: vi.fn(),
  RateLimitPresets: {
    public: {},
    auth: { maxRequests: 10, maxRequestsAuth: 30 },
    sensitive: { maxRequests: 5, maxRequestsAuth: 20 }
  }
}))

vi.mock('@/lib/activity-log', () => ({
  ActivityEvent: new Proxy(
    {},
    { get: (_t, key) => `user.${String(key).toLowerCase()}` }
  ),
  logActivity: Object.assign(vi.fn(), { fireAndForget: vi.fn() })
}))

vi.mock('@/lib/auth/unified-auth', () => ({
  authenticate: vi.fn()
}))

vi.mock('@/lib/auth/account', () => ({
  resolveAccountByPubkey: vi.fn()
}))

vi.mock('@/lib/account/merge', () => ({
  linkPubkeyToAccount: vi.fn()
}))

vi.mock('@/lib/user', () => ({
  createNewUser: vi.fn()
}))

vi.mock('@simplewebauthn/server', () => ({
  generateRegistrationOptions: vi.fn(
    async (opts: { rpID: string; rpName: string }) => ({
      challenge: 'test-challenge',
      rp: { id: opts.rpID, name: opts.rpName }
    })
  ),
  verifyRegistrationResponse: vi.fn()
}))

// resolveRpContext reads `community_name`; honor the requested keys (mirrors the
// real getSettings, which returns only the requested ones) so the
// community_name -> rpName -> rp.name flow is actually exercised. Seeding a
// non-default community_name guards against silent fallback to 'LaWallet'.
vi.mock('@/lib/settings', () => ({
  getSettings: vi.fn(async (keys?: string[]) => {
    const all: Record<string, string> = { community_name: 'Acme Co' }
    if (!keys) return all
    return keys.reduce(
      (acc, key) => {
        if (all[key] !== undefined) acc[key] = all[key]
        return acc
      },
      {} as Record<string, string>
    )
  })
}))
vi.mock('@/lib/public-url', () => ({
  resolveApiUrl: vi.fn(async () => 'http://localhost:3000')
}))

import { POST as optionsRoute } from '@/app/api/auth/passkey/registration/options/route'
import { POST as verifyRoute } from '@/app/api/auth/passkey/registration/verify/route'
import {
  generateRegistrationOptions,
  verifyRegistrationResponse
} from '@simplewebauthn/server'
import { authenticate } from '@/lib/auth/unified-auth'
import { resolveAccountByPubkey } from '@/lib/auth/account'
import { linkPubkeyToAccount } from '@/lib/account/merge'
import { createNewUser } from '@/lib/user'
import { getSettings } from '@/lib/settings'
import { Role } from '@/lib/auth/permissions'
import { logger } from '@/lib/logger'
import { proofContent } from '@/lib/account/proof-format'

const CHALLENGE = 'x'.repeat(43)

const sk = generateSecretKey()
const PUBKEY = getPublicKey(sk)

function proofFor(nonce: string, signWith = sk) {
  return JSON.parse(
    JSON.stringify(
      finalizeEvent(
        {
          kind: 22242,
          created_at: Math.floor(Date.now() / 1000),
          tags: [['challenge', nonce]],
          content: proofContent('passkey-registration')
        },
        signWith
      )
    )
  )
}

const WEBAUTHN_CREDENTIAL = {
  id: 'cred-1',
  rawId: 'cred-1',
  type: 'public-key',
  response: { clientDataJSON: 'x', attestationObject: 'x' },
  clientExtensionResults: {}
}

function seedChallengeRow() {
  vi.mocked(prismaMock.webAuthnChallenge.delete).mockResolvedValue({
    challenge: CHALLENGE,
    flow: 'REGISTER',
    userId: null,
    rpId: 'localhost',
    origin: 'http://localhost:3000',
    expiresAt: new Date(Date.now() + 60_000)
  } as any)
}

function seedVerification() {
  vi.mocked(verifyRegistrationResponse).mockResolvedValue({
    verified: true,
    registrationInfo: {
      credential: {
        id: 'cred-1',
        publicKey: new Uint8Array([1, 2, 3]),
        counter: 0,
        transports: ['internal']
      },
      credentialDeviceType: 'multiDevice',
      credentialBackedUp: true,
      aaguid: 'aaguid-1'
    }
  } as any)
}

function verifyBody(overrides?: Record<string, unknown>) {
  return {
    challenge: CHALLENGE,
    credential: WEBAUTHN_CREDENTIAL,
    pubkey: PUBKEY,
    proof: proofFor(CHALLENGE),
    ...overrides
  }
}

beforeEach(() => {
  resetPrismaMock()
  vi.clearAllMocks()
  seedChallengeRow()
  seedVerification()
  vi.mocked(prismaMock.webAuthnChallenge.create).mockResolvedValue({} as any)
  // storeWebAuthnChallenge chains .catch on this fire-and-forget GC call.
  vi.mocked(prismaMock.webAuthnChallenge.deleteMany).mockResolvedValue({
    count: 0
  } as any)
  vi.mocked(prismaMock.passkeyCredential.create).mockImplementation((async (
    args: any
  ) => ({
    ...args.data,
    createdAt: new Date(),
    lastUsedAt: null
  })) as any)
  vi.mocked(createNewUser).mockResolvedValue({ id: 'new-user' } as any)
})

describe('POST /api/auth/passkey/registration/options', () => {
  it('mints options and stores a REGISTER challenge with no bound user', async () => {
    const response = await optionsRoute(
      createNextRequest('/api/auth/passkey/registration/options', {
        method: 'POST',
        body: {}
      })
    )
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.options.challenge).toBe('test-challenge')
    // The configured community_name flows through to the WebAuthn rp.name
    // shown in the OS passkey enrollment prompt (no silent 'LaWallet' fallback).
    expect(body.options.rp.name).toBe('Acme Co')
    expect(body.options.rp.id).toBe('localhost')
    expect(getSettings).toHaveBeenCalledWith(['community_name'])
    expect(prismaMock.webAuthnChallenge.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ flow: 'REGISTER', userId: null })
    })
  })

  it('tags the user handle as derived mode, parameter set 0x02', async () => {
    await optionsRoute(
      createNextRequest('/api/auth/passkey/registration/options', {
        method: 'POST',
        body: {}
      })
    )
    const { userID, userName } = vi.mocked(generateRegistrationOptions).mock
      .calls[0][0] as { userID: Uint8Array; userName: string }
    const hex = Buffer.from(userID).toString('hex')
    expect(hex).toMatch(/^4e504b010102[0-9a-f]{32}$/)
    expect(userName).toBe(`lawallet-${hex.slice(12, 20)}`)
  })

  it('tags the handle as stored mode for an imported key', async () => {
    const pubkey =
      '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'
    const response = await optionsRoute(
      createNextRequest('/api/auth/passkey/registration/options', {
        method: 'POST',
        body: { storedPubkey: pubkey }
      })
    )
    expect(response.status).toBe(200)
    const { userID, userName } = vi.mocked(generateRegistrationOptions).mock
      .calls[0][0] as { userID: Uint8Array; userName: string }
    expect(Buffer.from(userID).toString('hex')).toBe(`4e504b0102${pubkey}`)
    expect(userName).toBe('lawallet-79be667e')
  })

  it('rejects an invalid storedPubkey instead of minting a derived handle', async () => {
    const response = await optionsRoute(
      createNextRequest('/api/auth/passkey/registration/options', {
        method: 'POST',
        body: { storedPubkey: 'not-a-key' }
      })
    )
    expect(response.status).toBe(400)
    expect(generateRegistrationOptions).not.toHaveBeenCalled()
  })

  it('still accepts an absent body', async () => {
    const response = await optionsRoute(
      createNextRequest('/api/auth/passkey/registration/options', {
        method: 'POST'
      })
    )
    expect(response.status).toBe(200)
  })

  it('falls back to "LaWallet" for rp.name when community_name is unset', async () => {
    // `withErrorHandling` runs `checkMaintenance` first (it asks for
    // maintenance_enabled via the hot cache), so a once-only return value would
    // be consumed before resolveRpContext's read. Override the whole impl.
    vi.mocked(getSettings).mockImplementation(async () => ({}))
    try {
      const response = await optionsRoute(
        createNextRequest('/api/auth/passkey/registration/options', {
          method: 'POST',
          body: {}
        })
      )
      expect(response.status).toBe(200)
      const body = await response.json()
      expect(body.options.rp.name).toBe('LaWallet')
      expect(getSettings).toHaveBeenCalledWith(['community_name'])
    } finally {
      vi.mocked(getSettings).mockRestore()
    }
  })

  it('binds the RP to the page origin when it is this host, not the endpoint', async () => {
    // endpoint (resolveApiUrl) says localhost:3000, but the page runs on
    // wallet.example.com — login asserts with that hostname, so must we.
    const response = await optionsRoute(
      createNextRequest('/api/auth/passkey/registration/options', {
        method: 'POST',
        body: {},
        headers: {
          origin: 'https://wallet.example.com',
          'x-forwarded-host': 'wallet.example.com'
        }
      })
    )
    const body = await response.json()
    expect(body.options.rp.id).toBe('wallet.example.com')
    expect(prismaMock.webAuthnChallenge.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        rpId: 'wallet.example.com',
        origin: 'https://wallet.example.com'
      })
    })
  })

  it('ignores an Origin from another host and keeps the endpoint', async () => {
    const response = await optionsRoute(
      createNextRequest('/api/auth/passkey/registration/options', {
        method: 'POST',
        body: {},
        headers: { origin: 'https://evil.example', host: 'localhost:3000' }
      })
    )
    const body = await response.json()
    expect(body.options.rp.id).toBe('localhost')
    expect(prismaMock.webAuthnChallenge.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ origin: 'http://localhost:3000' })
    })
  })

  it('does not request community_name through the hot settings cache', async () => {
    await optionsRoute(
      createNextRequest('/api/auth/passkey/registration/options', {
        method: 'POST',
        body: {}
      })
    )
    // Regression guard: the hot snapshot (HOT_SETTING_KEYS) excludes
    // community_name, so requesting { cache: 'hot' } would always return {} and
    // force the 'LaWallet' fallback. The fix reads community_name from the DB.
    expect(getSettings).toHaveBeenCalledWith(['community_name'])
    expect(getSettings).not.toHaveBeenCalledWith(['community_name'], {
      cache: 'hot'
    })
  })
})

describe('POST /api/auth/passkey/registration/verify — signup', () => {
  it('creates the account for an unowned derived pubkey (no key custody)', async () => {
    vi.mocked(resolveAccountByPubkey).mockResolvedValue(null)

    const response = await verifyRoute(
      createNextRequest('/api/auth/passkey/registration/verify', {
        method: 'POST',
        body: verifyBody()
      })
    )
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.pubkey).toBe(PUBKEY)
    expect(body.credential.pubkey).toBe(PUBKEY)
    // No token, no signer key — client logs in via NIP-98.
    expect(body.token).toBeUndefined()
    expect(body.signerKey).toBeUndefined()
    expect(vi.mocked(createNewUser)).toHaveBeenCalledWith(PUBKEY)
    expect(prismaMock.managedNostrKey.create).not.toHaveBeenCalled()
    expect(prismaMock.passkeyCredential.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        id: 'cred-1',
        userId: 'new-user',
        pubkey: PUBKEY
      })
    })
  })

  it('accepts the web origin plus the Android apk-key-hash origins', async () => {
    vi.mocked(resolveAccountByPubkey).mockResolvedValue(null)

    const response = await verifyRoute(
      createNextRequest('/api/auth/passkey/registration/verify', {
        method: 'POST',
        body: verifyBody()
      })
    )
    expect(response.status).toBe(200)
    expect(verifyRegistrationResponse).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedOrigin: [
          'http://localhost:3000',
          'android:apk-key-hash:FG3pg8VzBlDY7rmVLzT8ZBagg0LmHb6oigSWsj_PROU'
        ],
        expectedRPID: 'localhost'
      })
    )
  })

  it('attaches the credential when the derived pubkey already has an account', async () => {
    vi.mocked(resolveAccountByPubkey).mockResolvedValue({
      id: 'existing-user',
      primaryPubkey: PUBKEY,
      authPubkey: PUBKEY,
      role: 'USER'
    } as any)

    const response = await verifyRoute(
      createNextRequest('/api/auth/passkey/registration/verify', {
        method: 'POST',
        body: verifyBody()
      })
    )
    expect(response.status).toBe(200)
    expect(vi.mocked(createNewUser)).not.toHaveBeenCalled()
    expect(prismaMock.passkeyCredential.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ userId: 'existing-user' })
    })
  })

  it('401s when the proof answers a different challenge', async () => {
    vi.mocked(resolveAccountByPubkey).mockResolvedValue(null)
    const response = await verifyRoute(
      createNextRequest('/api/auth/passkey/registration/verify', {
        method: 'POST',
        body: verifyBody({ proof: proofFor('another-nonce') })
      })
    )
    expect(response.status).toBe(401)
    expect(vi.mocked(createNewUser)).not.toHaveBeenCalled()
  })

  it('401s when the proof is signed by a key other than the claimed pubkey', async () => {
    vi.mocked(resolveAccountByPubkey).mockResolvedValue(null)
    const otherSk = generateSecretKey()
    const response = await verifyRoute(
      createNextRequest('/api/auth/passkey/registration/verify', {
        method: 'POST',
        body: verifyBody({ proof: proofFor(CHALLENGE, otherSk) })
      })
    )
    expect(response.status).toBe(401)
  })

  it('401s generically but logs and reports why the attestation was rejected', async () => {
    vi.stubEnv('SENTRY_DSN', 'https://key@sentry.example/1')
    const reason = new Error('Unexpected registration response origin')
    vi.mocked(verifyRegistrationResponse).mockRejectedValue(reason)
    try {
      const response = await verifyRoute(
        createNextRequest('/api/auth/passkey/registration/verify', {
          method: 'POST',
          body: verifyBody()
        })
      )
      expect(response.status).toBe(401)
      expect((await response.json()).error.message).toBe(
        'Passkey verification failed'
      )
      expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
        expect.objectContaining({ err: String(reason) }),
        'Passkey registration verify rejected'
      )
      await vi.waitFor(() =>
        expect(captureException).toHaveBeenCalledWith(
          reason,
          expect.objectContaining({ level: 'warning' })
        )
      )
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('still logs but skips Sentry when SENTRY_DSN is unset', async () => {
    vi.stubEnv('SENTRY_DSN', '')
    captureException.mockClear()
    vi.mocked(verifyRegistrationResponse).mockRejectedValue(new Error('bad'))
    try {
      const response = await verifyRoute(
        createNextRequest('/api/auth/passkey/registration/verify', {
          method: 'POST',
          body: verifyBody()
        })
      )
      expect(response.status).toBe(401)
      expect(vi.mocked(logger.warn)).toHaveBeenCalled()
      expect(captureException).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('401s on challenge replay (row already consumed)', async () => {
    vi.mocked(prismaMock.webAuthnChallenge.delete).mockRejectedValue(
      new Error('not found')
    )
    const response = await verifyRoute(
      createNextRequest('/api/auth/passkey/registration/verify', {
        method: 'POST',
        body: verifyBody()
      })
    )
    expect(response.status).toBe(401)
  })

  it('409s on a duplicate credential id', async () => {
    vi.mocked(resolveAccountByPubkey).mockResolvedValue(null)
    vi.mocked(prismaMock.passkeyCredential.create).mockRejectedValue({
      code: 'P2002'
    })
    const response = await verifyRoute(
      createNextRequest('/api/auth/passkey/registration/verify', {
        method: 'POST',
        body: verifyBody()
      })
    )
    expect(response.status).toBe(409)
  })
})

describe('POST /api/auth/passkey/registration/verify — add to account', () => {
  const CALLER = {
    id: 'caller-account',
    primaryPubkey: 'c'.repeat(64),
    authPubkey: 'c'.repeat(64),
    role: 'USER'
  }

  function authedRequest(body: unknown) {
    return createNextRequest('/api/auth/passkey/registration/verify', {
      method: 'POST',
      headers: { authorization: 'Bearer test-token' },
      body
    })
  }

  beforeEach(() => {
    vi.mocked(authenticate).mockResolvedValue({
      pubkey: CALLER.primaryPubkey,
      role: Role.USER,
      method: 'jwt'
    } as any)
  })

  it('links the derived pubkey as a secondary identity on the caller', async () => {
    vi.mocked(resolveAccountByPubkey).mockImplementation(async pk =>
      pk === CALLER.primaryPubkey ? (CALLER as any) : null
    )

    const response = await verifyRoute(authedRequest(verifyBody()))
    expect(response.status).toBe(200)
    expect(vi.mocked(linkPubkeyToAccount)).toHaveBeenCalledWith(
      CALLER.id,
      PUBKEY,
      undefined
    )
    expect(vi.mocked(createNewUser)).not.toHaveBeenCalled()
    expect(prismaMock.passkeyCredential.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ userId: CALLER.id, pubkey: PUBKEY })
    })
  })

  it('409s when the derived pubkey belongs to a different account', async () => {
    vi.mocked(resolveAccountByPubkey).mockImplementation(async pk =>
      pk === CALLER.primaryPubkey
        ? (CALLER as any)
        : ({ id: 'someone-else' } as any)
    )

    const response = await verifyRoute(authedRequest(verifyBody()))
    expect(response.status).toBe(409)
    expect(vi.mocked(linkPubkeyToAccount)).not.toHaveBeenCalled()
  })

  it('does not link again when the pubkey is already the caller own identity', async () => {
    vi.mocked(resolveAccountByPubkey).mockImplementation(async pk =>
      pk === CALLER.primaryPubkey || pk === PUBKEY ? (CALLER as any) : null
    )

    const response = await verifyRoute(authedRequest(verifyBody()))
    expect(response.status).toBe(200)
    expect(vi.mocked(linkPubkeyToAccount)).not.toHaveBeenCalled()
  })
})
