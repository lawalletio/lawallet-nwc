import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

const databaseUrl = process.env.CARD_PAYMENT_TEST_DATABASE_URL
const databaseName = databaseUrl ? new URL(databaseUrl).pathname.slice(1) : ''
const runDatabaseTests = !!databaseUrl && /(?:_e2e|_test)$/.test(databaseName)

// The backup engine imports the shared `@/lib/prisma` client, which connects
// to DATABASE_URL. Bind it to the guarded URL instead, so this file cannot
// read or write anywhere but a disposable `_test` / `_e2e` database.
vi.mock('@/lib/prisma', async () => {
  const url = process.env.CARD_PAYMENT_TEST_DATABASE_URL
  const name = url ? new URL(url).pathname.slice(1) : ''
  if (!url || !/(?:_e2e|_test)$/.test(name)) return { prisma: {} }
  const { createPrismaClient } = await import('@/lib/create-prisma-client')
  return { prisma: createPrismaClient(url) }
})

import { prisma } from '@/lib/prisma'
import { buildBackup } from '@/lib/backup/export'
import { parseBackupFile, type ParsedBackup } from '@/lib/backup/archive'
import { applyBackup } from '@/lib/backup/import'
import { receiptPubkey } from '@/lib/proxy/nostr'
import { decryptProxySecret, encryptProxySecret } from '@/lib/proxy/vault'
import {
  backupCategoryEnum,
  backupImportRequestSchema,
  type BackupCategory
} from '@/lib/validation/schemas'

/**
 * What the Prisma mock cannot show: that every column of a backed-up row
 * really comes back from an export (arrays, Json and its null, BigInt, Bytes,
 * enums), and that a replace is refused, with every live row still in place,
 * when emptying a table would take rows of other tables with it.
 *
 * The database is shared with the other files of the tier, so nothing here
 * runs a replace that succeeds (`backup-restore-new-instance` does): the archive is narrowed to this file's own
 * rows and restored in merge mode.
 */
describe.skipIf(!runDatabaseTests)('backup restore against PostgreSQL', () => {
  const s = randomUUID().slice(0, 8)
  const userId = `bk-user-${s}`
  const plainUserId = `bk-plain-${s}`
  const walletId = `bk-wallet-${s}`
  const username = `bk${s}`
  const designId = `bk-design-${s}`
  const cardId = `bk-card-${s}`
  const tokenId = `bk-token-${s}`
  const invoiceId = `bk-invoice-${s}`
  const plainInvoiceId = `bk-invoice-plain-${s}`
  const proxyId = `bk-proxy-${s}`
  const NWC = `nostr+walletconnect://${'c'.repeat(64)}?relay=wss%3A%2F%2Frelay.test&secret=${'d'.repeat(64)}`
  const nsec = '1'.repeat(64)
  const at = new Date('2026-02-02T00:00:00.000Z')

  let archive: ParsedBackup

  const stored = async () => ({
    users: await prisma.user.findMany({
      where: { id: { in: [userId, plainUserId] } },
      orderBy: { id: 'asc' }
    }),
    wallet: await prisma.remoteWallet.findUnique({ where: { id: walletId } }),
    address: await prisma.lightningAddress.findUnique({ where: { username } }),
    card: await prisma.card.findUnique({ where: { id: cardId } }),
    token: await prisma.cardActivationToken.findUnique({
      where: { id: tokenId }
    }),
    invoices: await prisma.invoice.findMany({
      where: { id: { in: [invoiceId, plainInvoiceId] } },
      orderBy: { id: 'asc' }
    }),
    proxy: await prisma.proxyServiceConfig.findUnique({
      where: { id: proxyId },
      omit: { nwcCiphertext: true, receiptNsecCiphertext: true }
    })
  })

  /** This file's rows of the archive, as a backup of `categories`. */
  const mine = (
    categories: BackupCategory[] = backupCategoryEnum.options
  ): ParsedBackup => ({
    manifest: { ...archive.manifest, categories },
    tables: Object.fromEntries(
      Object.entries(archive.tables).map(([table, rows]) => [
        table,
        rows.filter(row => JSON.stringify(row).includes(s))
      ])
    )
  })

  const removeAll = async () => {
    await prisma.proxyPayment.deleteMany({ where: { invoiceId } })
    await prisma.invoice.deleteMany({
      where: { id: { in: [invoiceId, plainInvoiceId] } }
    })
    await prisma.card.deleteMany({ where: { id: cardId } })
    await prisma.cardDesign.deleteMany({ where: { id: designId } })
    await prisma.user.deleteMany({
      where: { id: { in: [userId, plainUserId] } }
    })
    await prisma.proxyServiceConfig.deleteMany({ where: { id: proxyId } })
  }

  beforeAll(async () => {
    if (!runDatabaseTests) return
    await prisma.user.create({
      data: {
        id: userId,
        pubkey: `a${s}`.padEnd(64, '0'),
        role: 'OPERATOR',
        pollsDismissedAt: at,
        voucherDepositPolicy: 'ALLOWLIST',
        allowVouchers: true,
        voucherSenderAllowlist: ['b'.repeat(64), 'c'.repeat(64)],
        currencyPrefs: { display: 'ARS' },
        cardRecoveryEnabled: false,
        cardBalanceShared: false
      }
    })
    // Every column at its default: the Json columns hold SQL NULL.
    await prisma.user.create({
      data: { id: plainUserId, pubkey: `d${s}`.padEnd(64, '0') }
    })
    await prisma.remoteWallet.create({
      data: {
        id: walletId,
        userId,
        name: 'main',
        type: 'LND',
        config: { macaroon: 'm' },
        status: 'DEAD',
        custody: 'BACKEND',
        diedAt: at,
        diedReason: 'unresponsive',
        lastBalanceSats: 2100,
        lastBalanceAt: at
      }
    })
    await prisma.lightningAddress.create({
      data: {
        username,
        userId,
        remoteWalletId: walletId,
        isPrimary: true,
        aliasProtocols: { lnurl: true }
      }
    })
    await prisma.cardDesign.create({
      data: { id: designId, imageUrl: 'https://x.test/c.png', description: 'd' }
    })
    await prisma.card.create({ data: { id: cardId, designId, userId } })
    await prisma.cardActivationToken.create({
      data: {
        id: tokenId,
        cardId,
        qrPayload: `https://x.test/activate/${tokenId}`,
        purpose: 'RECOVER',
        recoverFromUserId: userId
      }
    })
    await prisma.invoice.create({
      data: {
        id: invoiceId,
        bolt11: `lnbc-${s}`,
        paymentHash: `e${s}`.padEnd(64, '0'),
        amountSats: 21,
        amountMsats: BigInt(21_500),
        description: 'zap',
        purpose: 'LUD16_PAYMENT',
        status: 'PAID',
        userId,
        remoteWalletId: walletId,
        zapRequest: { kind: 9734 },
        zapRequestJson: '{"kind":9734}',
        zapReceipt: { kind: 9735 },
        zapReceiptJson: '{"kind":9735}',
        zapReceiptEventId: 'f'.repeat(64),
        zapReceiptPublishedAt: at,
        settlementNextPollAt: at,
        settlementPollAttempts: 4,
        expiresAt: at,
        paidAt: at
      }
    })
    await prisma.invoice.create({
      data: {
        id: plainInvoiceId,
        bolt11: `lnbc-plain-${s}`,
        paymentHash: `9${s}`.padEnd(64, '0'),
        amountSats: 1,
        description: '',
        purpose: 'LUD16_PAYMENT',
        expiresAt: at
      }
    })
    // Its own row, not the singleton the other files of the tier rewrite.
    await prisma.proxyServiceConfig.create({
      data: {
        id: proxyId,
        enabled: true,
        feeBps: 120,
        walletId: `bk-proxy-wallet-${s}`,
        nwcCiphertext: encryptProxySecret(NWC, proxyId, 'nwc'),
        receiptNsecCiphertext: encryptProxySecret(
          nsec,
          proxyId,
          'receipt-nsec'
        ),
        receiptPubkey: receiptPubkey(nsec),
        capabilities: { methods: ['pay_invoice'] },
        balanceMsats: BigInt(21_000_000)
      }
    })

    const { buffer } = await buildBackup(backupCategoryEnum.options, {
      activityLogLimit: 1
    })
    archive = await parseBackupFile(
      new File([new Uint8Array(buffer)], 'backup.zip')
    )
  })

  afterAll(async () => {
    if (!runDatabaseTests) return
    await removeAll()
    await prisma.$disconnect()
  })

  it('puts back every column of the rows it exported', async () => {
    const before = await stored()
    expect(before.users).toHaveLength(2)

    await removeAll()
    expect((await stored()).users).toEqual([])

    const result = await applyBackup(
      mine(),
      backupImportRequestSchema.parse({ mode: 'merge' })
    )

    expect(result.errors).toEqual([])
    expect(result.hadErrors).toBe(false)
    expect(await stored()).toEqual(before)

    // Prisma reads SQL NULL and a JSON `null` back as the same `null`; only
    // the first is what the column held, and what `IS NULL` filters match.
    const [nulls] = await prisma.$queryRaw<
      { users: bigint; invoices: bigint }[]
    >`
      SELECT
        (SELECT count(*) FROM "User"
          WHERE id = ${plainUserId} AND "currencyPrefs" IS NULL) AS users,
        (SELECT count(*) FROM "Invoice"
          WHERE id = ${plainInvoiceId} AND "zapRequest" IS NULL
            AND "zapReceipt" IS NULL AND metadata IS NULL) AS invoices`
    expect(nulls).toEqual({ users: BigInt(1), invoices: BigInt(1) })

    const proxy = await prisma.proxyServiceConfig.findUniqueOrThrow({
      where: { id: proxyId }
    })
    expect(decryptProxySecret(proxy.nwcCiphertext!, proxyId, 'nwc')).toBe(NWC)
    expect(
      decryptProxySecret(proxy.receiptNsecCiphertext!, proxyId, 'receipt-nsec')
    ).toBe(nsec)
  })

  it('refuses a replace that would delete, by cascade, rows the archive does not carry, and deletes nothing', async () => {
    await prisma.passkeyCredential.create({
      data: {
        id: `bk-passkey-${s}`,
        userId,
        publicKey: Buffer.from('k'),
        deviceType: 'multiDevice',
        rpId: 'x.test'
      }
    })
    const before = await stored()

    await expect(
      applyBackup(
        mine(['core', 'invoices']),
        backupImportRequestSchema.parse({ mode: 'replace' })
      )
    ).rejects.toThrow(
      /Replace refused, nothing was changed: it would also delete data this backup does not carry: .*passkeyCredential \(\d+\)/
    )

    expect(await stored()).toEqual(before)
    expect(await prisma.passkeyCredential.count({ where: { userId } })).toBe(1)
  })

  it('refuses to replace invoices while a proxy payment is not settled, and deletes nothing', async () => {
    await prisma.proxyPayment.create({
      data: {
        invoiceId,
        username,
        destination: 'someone@elsewhere.test',
        feeBps: 50,
        grossAmountMsats: BigInt(21_500),
        serviceFeeMsats: BigInt(107),
        destinationAmountMsats: BigInt(21_393),
        status: 'READY_TO_FORWARD'
      }
    })

    await expect(
      applyBackup(
        mine(['invoices']),
        backupImportRequestSchema.parse({ mode: 'replace' })
      )
    ).rejects.toThrow(/\d+ LUD-16 proxy payment\(s\) are not settled yet/)

    expect((await stored()).invoices).toHaveLength(2)
    expect(await prisma.proxyPayment.count({ where: { invoiceId } })).toBe(1)
  })

  describe('importing as a copy when a later row already has the first free name', () => {
    const ownerId = `bk-owner-${s}`
    const otherId = `bk-other-${s}`
    const name = `cp${s}`
    const copyDesignId = `bk-copy-design-${s}`

    /** Rows of the archive like this file's own, with other values. */
    const like = (
      table: 'lightningAddresses' | 'remoteWallets' | 'cards',
      rows: Record<string, unknown>[]
    ) => rows.map(row => ({ ...(mine().tables[table]![0] as object), ...row }))
    const merge = (tables: ParsedBackup['tables'], copy: string) =>
      applyBackup(
        { manifest: { ...archive.manifest, categories: ['core'] }, tables },
        backupImportRequestSchema.parse({
          mode: 'merge',
          perConflict: [{ id: copy, strategy: 'rename' }]
        })
      )

    beforeAll(async () => {
      if (!runDatabaseTests) return
      await prisma.user.createMany({
        data: [
          { id: ownerId, pubkey: `7${s}`.padEnd(64, '0') },
          { id: otherId, pubkey: `8${s}`.padEnd(64, '0') }
        ]
      })
      await prisma.cardDesign.create({
        data: { id: copyDesignId, imageUrl: '/c.png', description: 'd' }
      })
    })
    afterAll(async () => {
      if (!runDatabaseTests) return
      await prisma.card.deleteMany({ where: { designId: copyDesignId } })
      await prisma.cardDesign.deleteMany({ where: { id: copyDesignId } })
      await prisma.user.deleteMany({
        where: { id: { in: [ownerId, otherId] } }
      })
    })

    it('gives the copied address another name, and each card the address it had', async () => {
      await prisma.lightningAddress.create({
        data: { username: name, userId: otherId }
      })
      const address = { userId: ownerId, remoteWalletId: null }
      const card = { userId: ownerId, designId: copyDesignId }

      const result = await merge(
        {
          lightningAddresses: like('lightningAddresses', [
            { ...address, username: name, isPrimary: true },
            { ...address, username: `${name}-1`, isPrimary: false }
          ]),
          cards: like('cards', [
            { ...card, id: `bk-card-copied-${s}`, username: name },
            { ...card, id: `bk-card-own-${s}`, username: `${name}-1` }
          ])
        },
        `lightningAddresses:${name}`
      )

      expect(result.errors).toEqual([])
      expect(
        await prisma.lightningAddress.findMany({
          where: { username: { startsWith: name } },
          select: { username: true, userId: true, isPrimary: true },
          orderBy: { username: 'asc' }
        })
      ).toEqual([
        { username: name, userId: otherId, isPrimary: false },
        { username: `${name}-1`, userId: ownerId, isPrimary: false },
        // The primary address of the archive is the one that was copied.
        { username: `${name}-2`, userId: ownerId, isPrimary: true }
      ])
      expect(
        await prisma.card.findMany({
          where: { designId: copyDesignId },
          select: { id: true, username: true },
          orderBy: { id: 'asc' }
        })
      ).toEqual([
        { id: `bk-card-copied-${s}`, username: `${name}-2` },
        { id: `bk-card-own-${s}`, username: `${name}-1` }
      ])
    })

    it('gives the copied wallet a name its account does not use, whatever other accounts call theirs', async () => {
      const live = `bk-copy-live-${s}`
      const [copied, own, others] = ['a', 'b', 'c'].map(
        id => `bk-copy-${id}-${s}`
      )
      await prisma.remoteWallet.create({
        data: {
          id: live,
          userId: ownerId,
          name: 'main',
          type: 'LND',
          config: { macaroon: 'm' }
        }
      })
      const wallet = { userId: ownerId, isDefault: false }

      const result = await merge(
        {
          remoteWallets: like('remoteWallets', [
            { ...wallet, id: copied, name: 'main' },
            { ...wallet, id: own, name: 'main-1' },
            { ...wallet, id: others, userId: otherId, name: 'main-2' }
          ])
        },
        `remoteWallets:${copied}`
      )

      expect(result.errors).toEqual([])
      const wallets = await prisma.remoteWallet.findMany({
        where: { userId: { in: [ownerId, otherId] } },
        select: { id: true, name: true }
      })
      expect(
        Object.fromEntries(wallets.map(({ id, name }) => [id, name]))
      ).toEqual({
        [live]: 'main',
        [own]: 'main-1',
        [copied]: 'main-2',
        [others]: 'main-2'
      })
    })
  })
})
