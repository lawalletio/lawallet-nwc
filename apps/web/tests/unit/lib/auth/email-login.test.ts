import { beforeEach, describe, expect, it, vi } from 'vitest'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'

vi.mock('@/lib/config', async () =>
  (await import('@/tests/helpers/module-mocks')).configMock({
    keyVault: { secret: 'k'.repeat(48), enabled: true }
  })
)
vi.mock('@/lib/logger', async () =>
  (await import('@/tests/helpers/module-mocks')).loggerMock()
)
vi.mock('@/lib/user', () => ({ createNewUser: vi.fn() }))

import {
  linkEmailToAccount,
  loginOrSignupByEmail
} from '@/lib/auth/email-login'
import { decryptNsec, encryptNsec } from '@/lib/auth/key-vault'
import { getPublicKeyFromPrivate } from '@/lib/nostr'
import { createNewUser } from '@/lib/user'
import { ConflictError, NotFoundError } from '@/types/server/errors'

const EMAIL = 'ana@example.com'
const SECRET = '1'.repeat(64)
const taken = Object.assign(new Error('Unique constraint'), { code: 'P2002' })

/** The account that holds the email, as the lookup returns it. */
const holder = (managed = true) =>
  ({
    user: {
      id: 'winner',
      pubkey: getPublicKeyFromPrivate(SECRET),
      managedNostrKey: managed
        ? { ciphertext: encryptNsec(SECRET, 'winner') }
        : null
    }
  }) as never

beforeEach(() => {
  resetPrismaMock()
  vi.mocked(createNewUser)
    .mockReset()
    .mockResolvedValue({} as never)
  vi.mocked(prismaMock.user.delete).mockResolvedValue({} as never)
})

describe('loginOrSignupByEmail', () => {
  it('signs in to the account that won when two links of a new email are used at once', async () => {
    vi.mocked(prismaMock.emailIdentity.findUnique)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(holder())
    vi.mocked(prismaMock.$transaction).mockRejectedValueOnce(taken)

    await expect(loginOrSignupByEmail(EMAIL)).resolves.toEqual({
      secretHex: SECRET,
      pubkey: getPublicKeyFromPrivate(SECRET),
      isNew: false
    })

    // The account this request had started is not left behind without an email.
    const started = vi.mocked(createNewUser).mock.calls[0][1]!.userId
    expect(prismaMock.user.delete).toHaveBeenCalledWith({
      where: { id: started }
    })
  })

  it('removes the account it started when the email cannot be stored', async () => {
    vi.mocked(prismaMock.emailIdentity.findUnique).mockResolvedValue(null)
    vi.mocked(prismaMock.$transaction).mockRejectedValueOnce(
      new Error('connection lost')
    )

    await expect(loginOrSignupByEmail(EMAIL)).rejects.toThrow('connection lost')

    const started = vi.mocked(createNewUser).mock.calls[0][1]!.userId
    expect(prismaMock.user.delete).toHaveBeenCalledWith({
      where: { id: started }
    })
  })

  it('sends an account without a hosted key back to its Nostr key', async () => {
    vi.mocked(prismaMock.emailIdentity.findUnique).mockResolvedValue(
      holder(false)
    )

    await expect(loginOrSignupByEmail(EMAIL)).rejects.toThrow(
      /sign in with your Nostr key/
    )
    expect(createNewUser).not.toHaveBeenCalled()
  })
})

describe('linkEmailToAccount', () => {
  it('gives an account without a hosted key one that its email can open', async () => {
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
      managedNostrKey: null
    } as never)

    await linkEmailToAccount('user-1', EMAIL)

    const identity = vi.mocked(prismaMock.nostrIdentity.create).mock.calls[0][0]
      .data
    const { ciphertext } = vi.mocked(prismaMock.managedNostrKey.create).mock
      .calls[0][0].data
    // The stored key is the linked one, and it never becomes the primary.
    expect(identity).toMatchObject({ userId: 'user-1', isPrimary: false })
    expect(
      getPublicKeyFromPrivate(decryptNsec(ciphertext as Uint8Array, 'user-1'))
    ).toBe(identity.pubkey)
    expect(prismaMock.emailIdentity.create).toHaveBeenCalledWith({
      data: { email: EMAIL, userId: 'user-1' }
    })
  })

  it('keeps the hosted key an account already has', async () => {
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
      managedNostrKey: { userId: 'user-1' }
    } as never)

    await linkEmailToAccount('user-1', EMAIL)

    expect(prismaMock.managedNostrKey.create).not.toHaveBeenCalled()
    expect(prismaMock.nostrIdentity.create).not.toHaveBeenCalled()
    expect(prismaMock.emailIdentity.create).toHaveBeenCalledOnce()
  })

  it('says the email is taken when another account claimed it meanwhile', async () => {
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
      managedNostrKey: { userId: 'user-1' }
    } as never)
    vi.mocked(prismaMock.emailIdentity.create).mockRejectedValue(taken)

    await expect(linkEmailToAccount('user-1', EMAIL)).rejects.toBeInstanceOf(
      ConflictError
    )
  })

  it('does not call another database failure a taken email', async () => {
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
      managedNostrKey: { userId: 'user-1' }
    } as never)
    vi.mocked(prismaMock.emailIdentity.create).mockRejectedValue(
      new Error('connection lost')
    )

    await expect(linkEmailToAccount('user-1', EMAIL)).rejects.toThrow(
      'connection lost'
    )
  })

  it('answers not found for an account that is gone', async () => {
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(null)

    await expect(linkEmailToAccount('gone', EMAIL)).rejects.toBeInstanceOf(
      NotFoundError
    )
  })
})
