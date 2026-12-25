import { describe, it, expect, vi, beforeEach } from 'vitest'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'

vi.mock('@/lib/config', () => ({
  getConfig: vi.fn(() => ({
    jwt: { secret: 'a'.repeat(48), enabled: true },
    keyVault: { secret: 'k'.repeat(48), enabled: true },
    isDevelopment: false,
    isTest: true
  }))
}))

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  withRequestLogging: (fn: any) => fn,
  getCurrentReqId: vi.fn(() => undefined)
}))

vi.mock('@/lib/activity-log', () => ({
  ActivityEvent: {
    ACCOUNT_PUBKEY_LINKED: 'user.account_pubkey_linked',
    ACCOUNT_PUBKEY_UNLINKED: 'user.account_pubkey_unlinked',
    ACCOUNT_PRIMARY_CHANGED: 'user.account_primary_changed',
    ACCOUNT_MERGED: 'user.account_merged'
  },
  logActivity: { fireAndForget: vi.fn() }
}))

// summarizeAccount resolves the primary pubkey's kind-0 through the server
// cache; the engine tests don't exercise relay behavior.
vi.mock('@/lib/nostr/profile-cache', () => ({
  resolveProfiles: vi.fn(async () => [])
}))

import {
  mergeAccounts,
  previewMerge,
  linkPubkeyToAccount,
  setPrimaryIdentity,
  unlinkIdentity
} from '@/lib/account/merge'
import { logActivity } from '@/lib/activity-log'
import { resolveProfiles } from '@/lib/nostr/profile-cache'
import { decryptNsec, encryptNsec } from '@/lib/auth/key-vault'
import { getPublicKeyFromPrivate } from '@/lib/nostr'
import { requestContext } from '@/lib/request-context'
import { resolveAccountByPubkey } from '@/lib/auth/account'
import {
  ConflictError,
  NotFoundError,
  ValidationError
} from '@/types/server/errors'

const A = 'user-a'
const B = 'user-b'
const PK_A = 'a'.repeat(64)
const PK_B = 'b'.repeat(64)
// A meaningful hosted key: the survivor's own primary identity.
const SURVIVOR_SECRET = '7'.repeat(64)
const survivorOwnKey = () => ({
  managedNostrKey: {
    exportedAt: null,
    ciphertext: encryptNsec(SURVIVOR_SECRET, A)
  },
  nostrIdentities: [
    {
      pubkey: getPublicKeyFromPrivate(SURVIVOR_SECRET),
      isPrimary: true,
      label: null
    }
  ]
})

/** Seeds the two tx.user.findUnique calls made at the top of mergeAccounts. */
function seedMergeUsers(overrides?: {
  survivor?: Partial<Record<string, unknown>>
  absorbed?: Partial<Record<string, unknown>>
}) {
  const survivor = {
    id: A,
    pubkey: PK_A,
    relays: null,
    managedNostrKey: null,
    lightningAddresses: [{ username: 'alice', isPrimary: true }],
    remoteWallets: [{ id: 'wa-default', isDefault: true }],
    ...overrides?.survivor
  }
  const absorbed = {
    id: B,
    pubkey: PK_B,
    relays: null,
    managedNostrKey: null,
    nostrIdentities: [{ pubkey: PK_B }],
    lightningAddresses: [{ username: 'bob' }],
    remoteWallets: [{ id: 'wb-1', name: 'NWC Wallet' }],
    ...overrides?.absorbed
  }
  vi.mocked(prismaMock.user.findUnique).mockImplementation(
    (args: any) =>
      Promise.resolve(
        args.where.id === A ? survivor : args.where.id === B ? absorbed : null
      ) as any
  )
  return { survivor, absorbed }
}

function seedMergeDefaults() {
  // Survivor's identities (for the combined-pubkey check) + wallet names.
  vi.mocked(prismaMock.nostrIdentity.findMany).mockResolvedValue([
    { pubkey: PK_A }
  ] as any)
  vi.mocked(prismaMock.remoteWallet.findMany).mockResolvedValue([
    { name: 'NWC Wallet' }
  ] as any)
  const count = { count: 1 }
  vi.mocked(prismaMock.nostrIdentity.updateMany).mockResolvedValue(count as any)
  vi.mocked(prismaMock.passkeyCredential.updateMany).mockResolvedValue(
    count as any
  )
  vi.mocked(prismaMock.lightningAddress.updateMany).mockResolvedValue(
    count as any
  )
  vi.mocked(prismaMock.remoteWallet.updateMany).mockResolvedValue(count as any)
  vi.mocked(prismaMock.card.updateMany).mockResolvedValue(count as any)
  vi.mocked(prismaMock.ntag424.updateMany).mockResolvedValue(count as any)
  vi.mocked(prismaMock.cardDesign.updateMany).mockResolvedValue(count as any)
  vi.mocked(prismaMock.invoice.updateMany).mockResolvedValue(count as any)
  vi.mocked(prismaMock.activityLog.updateMany).mockResolvedValue(count as any)
  vi.mocked(prismaMock.emailIdentity.updateMany).mockResolvedValue(count as any)
}

describe('mergeAccounts', () => {
  beforeEach(() => {
    resetPrismaMock()
    vi.clearAllMocks()
  })

  it('rejects self-merge', async () => {
    await expect(
      mergeAccounts({ survivorId: A, absorbedId: A, mainPubkey: PK_A })
    ).rejects.toBeInstanceOf(ValidationError)
  })

  it('refuses when both accounts custody a key and the absorbed one was never exported', async () => {
    seedMergeUsers({
      survivor: survivorOwnKey(),
      absorbed: { managedNostrKey: { exportedAt: null } }
    })
    seedMergeDefaults()

    await expect(
      mergeAccounts({ survivorId: A, absorbedId: B, mainPubkey: PK_A })
    ).rejects.toBeInstanceOf(ConflictError)
    // Nothing was written.
    expect(prismaMock.user.delete).not.toHaveBeenCalled()
    expect(prismaMock.nostrIdentity.updateMany).not.toHaveBeenCalled()
  })

  it('allows the merge when the absorbed custodied key was exported, and drops it', async () => {
    seedMergeUsers({
      survivor: survivorOwnKey(),
      absorbed: { managedNostrKey: { exportedAt: new Date() } }
    })
    seedMergeDefaults()

    await mergeAccounts({ survivorId: A, absorbedId: B, mainPubkey: PK_A })
    expect(prismaMock.managedNostrKey.delete).toHaveBeenCalledWith({
      where: { userId: B }
    })
    expect(prismaMock.managedNostrKey.create).not.toHaveBeenCalled()
  })

  it('swaps out the survivor’s email sign-in helper key for the absorbed key', async () => {
    const helper = '8'.repeat(64)
    const helperPk = getPublicKeyFromPrivate(helper)
    const absorbedSecret = '9'.repeat(64)
    seedMergeUsers({
      survivor: {
        managedNostrKey: {
          exportedAt: null,
          ciphertext: encryptNsec(helper, A)
        },
        nostrIdentities: [
          { pubkey: PK_A, isPrimary: true, label: null },
          { pubkey: helperPk, isPrimary: false, label: 'Email sign-in' }
        ]
      },
      absorbed: {
        managedNostrKey: {
          exportedAt: null,
          ciphertext: encryptNsec(absorbedSecret, B)
        }
      }
    })
    seedMergeDefaults()

    await mergeAccounts({ survivorId: A, absorbedId: B, mainPubkey: PK_A })

    expect(prismaMock.managedNostrKey.delete).toHaveBeenCalledWith({
      where: { userId: A }
    })
    expect(prismaMock.nostrIdentity.deleteMany).toHaveBeenCalledWith({
      where: { pubkey: helperPk, userId: A }
    })
    const { data } = vi.mocked(prismaMock.managedNostrKey.create).mock
      .calls[0][0] as any
    expect(decryptNsec(data.ciphertext, A)).toBe(absorbedSecret)
  })

  it('"Lose the key" merges past an unexported key and deletes it', async () => {
    seedMergeUsers({
      survivor: survivorOwnKey(),
      absorbed: { managedNostrKey: { exportedAt: null } }
    })
    seedMergeDefaults()

    await mergeAccounts({
      survivorId: A,
      absorbedId: B,
      mainPubkey: PK_A,
      discardUnexportedKey: true
    })

    expect(prismaMock.managedNostrKey.delete).toHaveBeenCalledWith({
      where: { userId: B }
    })
    expect(prismaMock.managedNostrKey.create).not.toHaveBeenCalled()
    expect(prismaMock.user.delete).toHaveBeenCalled()
  })

  it('moves addresses and wallets by owner only, keeping their links', async () => {
    seedMergeUsers()
    seedMergeDefaults()

    await mergeAccounts({ survivorId: A, absorbedId: B, mainPubkey: PK_A })

    // The survivor keeps its primary address: incoming ones are demoted…
    expect(prismaMock.lightningAddress.updateMany).toHaveBeenCalledWith({
      where: { userId: B, isPrimary: true },
      data: { isPrimary: false }
    })
    // …and re-parented touching only userId, so remoteWalletId links stay.
    expect(prismaMock.lightningAddress.updateMany).toHaveBeenCalledWith({
      where: { userId: B },
      data: { userId: A }
    })
    expect(prismaMock.remoteWallet.updateMany).toHaveBeenCalledWith({
      where: { userId: B, isDefault: true },
      data: { isDefault: false }
    })
  })

  it('re-homes an unexported key when the survivor has none (email accounts)', async () => {
    const secret = '3'.repeat(64)
    seedMergeUsers({
      absorbed: {
        managedNostrKey: {
          exportedAt: null,
          ciphertext: encryptNsec(secret, B)
        }
      }
    })
    seedMergeDefaults()

    await mergeAccounts({ survivorId: A, absorbedId: B, mainPubkey: PK_A })

    // Re-encrypted for the survivor (AAD is the userId), then removed from B.
    const { data } = vi.mocked(prismaMock.managedNostrKey.create).mock
      .calls[0][0] as any
    expect(data.userId).toBe(A)
    expect(decryptNsec(data.ciphertext, A)).toBe(secret)
    expect(prismaMock.managedNostrKey.delete).toHaveBeenCalledWith({
      where: { userId: B }
    })
    // Linked emails follow the account.
    expect(prismaMock.emailIdentity.updateMany).toHaveBeenCalledWith({
      where: { userId: B },
      data: { userId: A }
    })
  })

  it('rejects a mainPubkey that belongs to neither account', async () => {
    seedMergeUsers()
    seedMergeDefaults()

    await expect(
      mergeAccounts({
        survivorId: A,
        absorbedId: B,
        mainPubkey: 'c'.repeat(64)
      })
    ).rejects.toBeInstanceOf(ValidationError)
  })

  it('re-parents resources, deletes the shell, settles the primary, and mirrors User.pubkey', async () => {
    seedMergeUsers()
    seedMergeDefaults()

    const result = await mergeAccounts({
      survivorId: A,
      absorbedId: B,
      mainPubkey: PK_B
    })

    // Incoming identities re-parent with isPrimary cleared.
    expect(prismaMock.nostrIdentity.updateMany).toHaveBeenCalledWith({
      where: { userId: B },
      data: { userId: A, isPrimary: false }
    })
    // Every owned model re-parents.
    for (const model of [
      prismaMock.passkeyCredential,
      prismaMock.lightningAddress,
      prismaMock.remoteWallet,
      prismaMock.card,
      prismaMock.ntag424,
      prismaMock.cardDesign,
      prismaMock.invoice,
      prismaMock.activityLog,
      prismaMock.voucher,
      prismaMock.voucherTransfer,
      prismaMock.remoteWalletForwardReceipt,
      prismaMock.remoteWalletNotificationDelivery,
      prismaMock.cardActivationBonus,
      prismaMock.oAuthGrant,
      prismaMock.mcpPayment
    ]) {
      expect(model.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { userId: B } })
      )
    }
    // Shell deleted BEFORE the primary settles (User.pubkey unique).
    expect(prismaMock.user.delete).toHaveBeenCalledWith({ where: { id: B } })
    // Chosen main pubkey becomes primary and mirrors onto User.pubkey.
    expect(prismaMock.nostrIdentity.update).toHaveBeenCalledWith({
      where: { pubkey: PK_B },
      data: { isPrimary: true }
    })
    expect(prismaMock.user.update).toHaveBeenCalledWith({
      where: { id: A },
      data: { pubkey: PK_B }
    })
    expect(result.mainPubkey).toBe(PK_B)
    expect(logActivity.fireAndForget).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'user.account_merged', level: 'WARN' })
    )
  })

  it('moves connected apps, the MCP ledger, and the shared-helper tables before deleting the shell', async () => {
    seedMergeUsers()
    seedMergeDefaults()

    await mergeAccounts({ survivorId: A, absorbedId: B, mainPubkey: PK_A })

    // Every one of these cascades on User delete, so each must re-parent
    // before the absorbed row goes.
    const deleteOrder = vi.mocked(prismaMock.user.delete).mock
      .invocationCallOrder[0]
    for (const [name, model] of [
      ['oAuthGrant', prismaMock.oAuthGrant],
      ['mcpPayment', prismaMock.mcpPayment],
      ['voucher', prismaMock.voucher],
      ['voucherTransfer', prismaMock.voucherTransfer],
      ['remoteWalletForwardReceipt', prismaMock.remoteWalletForwardReceipt],
      [
        'remoteWalletNotificationDelivery',
        prismaMock.remoteWalletNotificationDelivery
      ],
      ['cardActivationBonus', prismaMock.cardActivationBonus],
      ['withdrawLink', prismaMock.withdrawLink]
    ] as const) {
      const updateMany = vi.mocked(model.updateMany)
      expect(updateMany, name).toHaveBeenCalledWith({
        where: { userId: B },
        data: { userId: A }
      })
      expect(updateMany.mock.invocationCallOrder[0], name).toBeLessThan(
        deleteOrder
      )
    }
  })

  it('returns the address and wallet counts reported by the re-parent', async () => {
    seedMergeUsers()
    seedMergeDefaults()
    vi.mocked(prismaMock.lightningAddress.updateMany).mockResolvedValue({
      count: 4
    } as any)
    vi.mocked(prismaMock.remoteWallet.updateMany).mockResolvedValue({
      count: 2
    } as any)

    const result = await mergeAccounts({
      survivorId: A,
      absorbedId: B,
      mainPubkey: PK_A
    })

    expect(result.movedAddresses).toBe(4)
    expect(result.movedWallets).toBe(2)
  })

  it('hands the default to the absorbed side when only it has a primary address', async () => {
    seedMergeUsers({
      survivor: { lightningAddresses: [] },
      absorbed: {
        lightningAddresses: [{ username: 'bob', isPrimary: true }]
      }
    })
    seedMergeDefaults()

    await mergeAccounts({ survivorId: A, absorbedId: B, mainPubkey: PK_A })

    // The primary wallet follows the primary address, which comes from B.
    expect(prismaMock.remoteWallet.updateMany).toHaveBeenCalledWith({
      where: { userId: A, isDefault: true },
      data: { isDefault: false }
    })
    expect(prismaMock.remoteWallet.updateMany).not.toHaveBeenCalledWith({
      where: { userId: B, isDefault: true },
      data: { isDefault: false }
    })
    expect(prismaMock.lightningAddress.updateMany).not.toHaveBeenCalledWith({
      where: { userId: B, isPrimary: true },
      data: { isPrimary: false }
    })
  })

  it('keeps the survivor primary flags: clears incoming isPrimary/isDefault when the survivor has them', async () => {
    seedMergeUsers()
    seedMergeDefaults()

    await mergeAccounts({ survivorId: A, absorbedId: B, mainPubkey: PK_A })

    expect(prismaMock.lightningAddress.updateMany).toHaveBeenCalledWith({
      where: { userId: B, isPrimary: true },
      data: { isPrimary: false }
    })
    expect(prismaMock.remoteWallet.updateMany).toHaveBeenCalledWith({
      where: { userId: B, isDefault: true },
      data: { isDefault: false }
    })
  })

  it('suffixes colliding incoming wallet names', async () => {
    seedMergeUsers()
    seedMergeDefaults()

    await mergeAccounts({ survivorId: A, absorbedId: B, mainPubkey: PK_A })

    // Incoming 'NWC Wallet' collides with the survivor's → renamed '(2)'.
    expect(prismaMock.remoteWallet.update).toHaveBeenCalledWith({
      where: { id: 'wb-1' },
      data: { name: 'NWC Wallet (2)' }
    })
  })

  it('applies the chosen primary address and default wallet (clear-then-set)', async () => {
    seedMergeUsers()
    seedMergeDefaults()

    await mergeAccounts({
      survivorId: A,
      absorbedId: B,
      mainPubkey: PK_A,
      resolutions: { primaryAddressUsername: 'bob', defaultWalletId: 'wb-1' }
    })

    // Address: clear every survivor-scope primary, then set the chosen one.
    expect(prismaMock.lightningAddress.updateMany).toHaveBeenCalledWith({
      where: { userId: A, isPrimary: true },
      data: { isPrimary: false }
    })
    expect(prismaMock.lightningAddress.update).toHaveBeenCalledWith({
      where: { username: 'bob' },
      data: { isPrimary: true }
    })
    // Wallet: same clear-then-set under the survivor scope.
    expect(prismaMock.remoteWallet.updateMany).toHaveBeenCalledWith({
      where: { userId: A, isDefault: true },
      data: { isDefault: false }
    })
    expect(prismaMock.remoteWallet.update).toHaveBeenCalledWith({
      where: { id: 'wb-1' },
      data: { isDefault: true }
    })
  })

  it('rejects resolutions referencing resources outside the two accounts', async () => {
    seedMergeUsers()
    seedMergeDefaults()
    await expect(
      mergeAccounts({
        survivorId: A,
        absorbedId: B,
        mainPubkey: PK_A,
        resolutions: { primaryAddressUsername: 'mallory' }
      })
    ).rejects.toBeInstanceOf(ValidationError)

    seedMergeUsers()
    seedMergeDefaults()
    await expect(
      mergeAccounts({
        survivorId: A,
        absorbedId: B,
        mainPubkey: PK_A,
        resolutions: { defaultWalletId: 'not-theirs' }
      })
    ).rejects.toBeInstanceOf(ValidationError)
  })

  it('unions both relay lists onto the survivor', async () => {
    seedMergeUsers({
      survivor: {
        relays: JSON.stringify(['wss://a.example', 'wss://shared.example'])
      },
      absorbed: {
        relays: JSON.stringify(['wss://b.example', 'wss://shared.example'])
      }
    })
    seedMergeDefaults()

    const result = await mergeAccounts({
      survivorId: A,
      absorbedId: B,
      mainPubkey: PK_A
    })

    expect(result.mergedRelays).toBe(3)
    expect(prismaMock.user.update).toHaveBeenCalledWith({
      where: { id: A },
      data: expect.objectContaining({
        pubkey: PK_A,
        relays: JSON.stringify([
          'wss://a.example',
          'wss://shared.example',
          'wss://b.example'
        ])
      })
    })
  })
})

describe('previewMerge', () => {
  beforeEach(() => {
    resetPrismaMock()
    vi.clearAllMocks()
  })

  function seedSummaries(
    absorbedManaged: { exportedAt: Date | null } | null,
    survivorManaged: ReturnType<typeof survivorOwnKey> | null = survivorOwnKey()
  ) {
    vi.mocked(prismaMock.user.findUnique).mockImplementation((args: any) => {
      const base = {
        relays: null,
        nostrIdentities: [],
        emailIdentities: [],
        lightningAddresses: [],
        remoteWallets: [],
        _count: {
          passkeyCredentials: 0,
          cards: 0,
          cardDesigns: 0,
          invoices: 0
        }
      }
      if (args.where.id === A) {
        return Promise.resolve({
          ...base,
          id: A,
          pubkey: PK_A,
          managedNostrKey: null,
          ...survivorManaged
        }) as any
      }
      if (args.where.id === B) {
        return Promise.resolve({
          ...base,
          id: B,
          pubkey: PK_B,
          managedNostrKey: absorbedManaged
        }) as any
      }
      return Promise.resolve(null) as any
    })
  }

  it('blocks when the absorbed account has an unexported custodied key', async () => {
    seedSummaries({ exportedAt: null })
    const preview = await previewMerge(A, B)
    expect(preview.blocked).toBe(true)
    expect(preview.collisions[0].kind).toBe('managed-key-unexported')
  })

  it('does not block when the key was exported', async () => {
    seedSummaries({ exportedAt: new Date() })
    const preview = await previewMerge(A, B)
    expect(preview.blocked).toBe(false)
  })

  it('moves an unexported key to a survivor that has none', async () => {
    seedSummaries({ exportedAt: null }, null)
    const preview = await previewMerge(A, B)
    expect(preview.blocked).toBe(false)
    expect(preview.collisions[0].kind).toBe('managed-key-moved')
  })

  it('refuses to preview a merge of an account with itself', async () => {
    await expect(previewMerge(A, A)).rejects.toBeInstanceOf(ValidationError)
  })

  it('says which primary address and default wallet stay when both accounts have one', async () => {
    seedSummaries(null, null)
    const seeded = vi
      .mocked(prismaMock.user.findUnique)
      .getMockImplementation()!
    const holding = async (args: any) => ({
      ...(await (seeded as any)(args)),
      lightningAddresses: [{ username: args.where.id, isPrimary: true }],
      remoteWallets: [
        { id: `w-${args.where.id}`, name: 'Main', isDefault: true }
      ]
    })
    vi.mocked(prismaMock.user.findUnique).mockImplementation(holding as any)

    const preview = await previewMerge(A, B)

    expect(preview.collisions.map(c => c.kind)).toEqual([
      'primary-address-kept',
      'default-wallet-kept'
    ])
    expect(preview.survivor.primaryAddress).toBe(A)

    // Only one side has them: nothing to choose between.
    vi.mocked(prismaMock.user.findUnique).mockImplementation(((args: any) =>
      args.where.id === A ? holding(args) : (seeded as any)(args)) as any)
    expect((await previewMerge(A, B)).collisions).toEqual([])
  })

  it('shows the profile of each account, and still works when the relays do not answer', async () => {
    seedSummaries(null, null)
    vi.mocked(resolveProfiles).mockResolvedValueOnce([
      { name: 'ana', displayName: 'Ana', picture: 'https://cdn.example/a.png' }
    ] as any)
    vi.mocked(resolveProfiles).mockRejectedValueOnce(new Error('relay down'))

    const { survivor, absorbed } = await previewMerge(A, B)

    expect(survivor.profile).toEqual({
      name: 'ana',
      displayName: 'Ana',
      picture: 'https://cdn.example/a.png'
    })
    expect(absorbed).toMatchObject({ userId: B, profile: null })
  })

  it('404s on a missing account', async () => {
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(null as any)
    await expect(previewMerge(A, B)).rejects.toBeInstanceOf(NotFoundError)
  })
})

describe('identity mutations', () => {
  beforeEach(() => {
    resetPrismaMock()
    vi.clearAllMocks()
  })

  it('linkPubkeyToAccount maps P2002 to 409', async () => {
    vi.mocked(prismaMock.nostrIdentity.create).mockRejectedValue({
      code: 'P2002'
    })
    await expect(linkPubkeyToAccount(A, PK_B)).rejects.toBeInstanceOf(
      ConflictError
    )
  })

  it('linkPubkeyToAccount links, logs, and drops the request account memo', async () => {
    vi.mocked(prismaMock.nostrIdentity.create).mockResolvedValue({} as any)
    vi.mocked(prismaMock.nostrIdentity.findUnique).mockResolvedValue({
      user: { id: A, pubkey: PK_A, role: 'USER' }
    } as any)

    await requestContext.run({ reqId: 'r1' }, async () => {
      await resolveAccountByPubkey(PK_A)
      await linkPubkeyToAccount(A, PK_B, 'phone')
      // memo dropped → the next lookup in this request reads the DB again
      await resolveAccountByPubkey(PK_A)
    })

    expect(prismaMock.nostrIdentity.create).toHaveBeenCalledWith({
      data: { pubkey: PK_B, userId: A, isPrimary: false, label: 'phone' }
    })
    expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(2)
    expect(logActivity.fireAndForget).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'user.account_pubkey_linked' })
    )
  })

  it('setPrimaryIdentity clears, sets, and mirrors onto User.pubkey', async () => {
    vi.mocked(prismaMock.nostrIdentity.findUnique).mockResolvedValue({
      pubkey: PK_B,
      userId: A,
      isPrimary: false
    } as any)

    await setPrimaryIdentity(A, PK_B)

    expect(prismaMock.nostrIdentity.updateMany).toHaveBeenCalledWith({
      where: { userId: A, isPrimary: true },
      data: { isPrimary: false }
    })
    expect(prismaMock.nostrIdentity.update).toHaveBeenCalledWith({
      where: { pubkey: PK_B },
      data: { isPrimary: true }
    })
    expect(prismaMock.user.update).toHaveBeenCalledWith({
      where: { id: A },
      data: { pubkey: PK_B }
    })
  })

  it('setPrimaryIdentity 404s for a foreign identity', async () => {
    vi.mocked(prismaMock.nostrIdentity.findUnique).mockResolvedValue({
      pubkey: PK_B,
      userId: 'someone-else',
      isPrimary: false
    } as any)
    await expect(setPrimaryIdentity(A, PK_B)).rejects.toBeInstanceOf(
      NotFoundError
    )
  })

  it('unlinkIdentity refuses the primary and the last identity', async () => {
    vi.mocked(prismaMock.nostrIdentity.findUnique).mockResolvedValue({
      pubkey: PK_A,
      userId: A,
      isPrimary: true
    } as any)
    await expect(unlinkIdentity(A, PK_A)).rejects.toBeInstanceOf(ConflictError)

    vi.mocked(prismaMock.nostrIdentity.findUnique).mockResolvedValue({
      pubkey: PK_B,
      userId: A,
      isPrimary: false
    } as any)
    vi.mocked(prismaMock.nostrIdentity.count).mockResolvedValue(1 as any)
    await expect(unlinkIdentity(A, PK_B)).rejects.toBeInstanceOf(ConflictError)
  })

  it('unlinkIdentity deletes a secondary when others remain', async () => {
    vi.mocked(prismaMock.nostrIdentity.findUnique).mockResolvedValue({
      pubkey: PK_B,
      userId: A,
      isPrimary: false
    } as any)
    vi.mocked(prismaMock.nostrIdentity.count).mockResolvedValue(2 as any)
    await unlinkIdentity(A, PK_B)
    expect(prismaMock.nostrIdentity.delete).toHaveBeenCalledWith({
      where: { pubkey: PK_B }
    })
  })
})
