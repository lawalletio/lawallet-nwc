import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi
} from 'vitest'

// A replace that succeeds empties tables the other files of the tier share, so
// this file works in a database of its own, next to the guarded one.
const { databaseUrl, ownUrl, ownName } = vi.hoisted(() => {
  const databaseUrl = process.env.CARD_PAYMENT_TEST_DATABASE_URL
  const name = databaseUrl ? new URL(databaseUrl).pathname.slice(1) : ''
  if (!databaseUrl || !/(?:_e2e|_test)$/.test(name)) return {}
  const ownName = `restore_${process.pid}_test`
  const own = new URL(databaseUrl)
  own.pathname = `/${ownName}`
  return { databaseUrl, ownUrl: own.toString(), ownName }
})

vi.mock('@/lib/prisma', async () => {
  if (!ownUrl) return { prisma: {} }
  const { createPrismaClient } = await import('@/lib/create-prisma-client')
  return { prisma: createPrismaClient(ownUrl) }
})

import { createPrismaClient } from '@/lib/create-prisma-client'
import { prisma } from '@/lib/prisma'
import { setPrimaryIdentity, linkPubkeyToAccount } from '@/lib/account/merge'
import { resolveAccountByPubkey } from '@/lib/auth/account'
import { applyBackup } from '@/lib/backup/import'
import { parseBackupFile, type ParsedBackup } from '@/lib/backup/archive'
import { buildBackup } from '@/lib/backup/export'
import { ensureZapReceiptSigner } from '@/lib/proxy/initialize-receipt-signer'
import { createNewUser } from '@/lib/user'
import {
  backupCategoryEnum,
  backupImportRequestSchema,
  type BackupCategory
} from '@/lib/validation/schemas'

/**
 * Disaster recovery, as an operator lives it: install again, start, sign in
 * once to reach the restore screen, restore. Starting and signing in write
 * rows of their own, through the same functions the server uses, and the
 * restore has to give the old instance back over them.
 */
describe.skipIf(!ownUrl)('restoring onto a new instance', () => {
  const admin = 'a'.repeat(64)
  const member = 'b'.repeat(64)
  let archive: ParsedBackup
  let old: { adminId: string; signer: string }

  /** First start, then the first sign-in, which claims the root role. */
  const bootAndSignIn = async () => {
    await ensureZapReceiptSigner()
    const user = await createNewUser(admin)
    await prisma.settings.create({ data: { name: 'root', value: admin } })
    await prisma.user.update({
      where: { id: user.id },
      data: { role: 'ADMIN' }
    })
    return user.id
  }
  const signer = async () =>
    (
      await prisma.proxyServiceConfig.findUniqueOrThrow({
        where: { id: 'default' }
      })
    ).receiptPubkey!
  const wipe = async () => {
    const tables = await prisma.$queryRaw<{ name: string }[]>`
      SELECT quote_ident(tablename) AS name FROM pg_tables
      WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`
    await prisma.$executeRawUnsafe(
      `TRUNCATE ${tables.map(t => t.name).join(', ')} CASCADE`
    )
  }
  const only = (categories: BackupCategory[]): ParsedBackup => ({
    ...archive,
    manifest: { ...archive.manifest, categories }
  })
  const replace = (backup = archive) =>
    applyBackup(backup, backupImportRequestSchema.parse({ mode: 'replace' }))

  beforeAll(async () => {
    if (!ownUrl) return
    const server = createPrismaClient(databaseUrl!)
    await server.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${ownName}"`)
    await server.$executeRawUnsafe(`CREATE DATABASE "${ownName}"`)
    await server.$disconnect()
    execFileSync('npx', ['prisma', 'migrate', 'deploy'], {
      env: { ...process.env, E2E_DATABASE_URL: ownUrl },
      stdio: 'pipe'
    })

    const adminId = await bootAndSignIn()
    await createNewUser(member)
    await prisma.remoteWallet.create({
      data: {
        id: 'w1',
        userId: adminId,
        name: 'main',
        type: 'LND',
        config: { macaroon: 'm' }
      }
    })
    await prisma.lightningAddress.create({
      data: { username: 'admin', userId: adminId, remoteWalletId: 'w1' }
    })
    await prisma.cardDesign.create({
      data: { id: 'd1', imageUrl: '/card.png', description: 'd' }
    })
    await prisma.card.create({
      data: { id: 'c1', designId: 'd1', userId: adminId, remoteWalletId: 'w1' }
    })
    await prisma.invoice.create({
      data: {
        id: 'i1',
        bolt11: 'lnbc1',
        paymentHash: 'e'.repeat(64),
        amountSats: 21,
        description: '',
        purpose: 'LUD16_PAYMENT',
        status: 'PAID',
        userId: adminId,
        remoteWalletId: 'w1',
        expiresAt: new Date('2026-01-01T00:00:00.000Z')
      }
    })
    old = { adminId, signer: await signer() }
    const { buffer } = await buildBackup(backupCategoryEnum.options, {
      activityLogLimit: 100
    })
    archive = await parseBackupFile(
      new File([new Uint8Array(buffer)], 'backup.zip')
    )
  }, 120_000)

  beforeEach(wipe)

  afterAll(async () => {
    if (!ownUrl) return
    await prisma.$disconnect()
    const server = createPrismaClient(databaseUrl!)
    await server.$executeRawUnsafe(
      `DROP DATABASE IF EXISTS "${ownName}" WITH (FORCE)`
    )
    await server.$disconnect()
  })

  it('replace gives back the old accounts, their belongings and the signing key', async () => {
    const newId = await bootAndSignIn()
    expect(newId).not.toBe(old.adminId)
    expect(await signer()).not.toBe(old.signer)
    await prisma.nostrIdentity.update({
      where: { pubkey: admin },
      data: { label: 'Laptop' }
    })

    const result = await replace()

    expect(result).toMatchObject({ hadErrors: false, errors: [] })
    expect(await signer()).toBe(old.signer)
    // The key that signed in here opens the restored account from now on.
    expect(await resolveAccountByPubkey(admin)).toMatchObject({
      id: old.adminId,
      primaryPubkey: admin,
      role: 'ADMIN'
    })
    const owned = { userId: old.adminId, remoteWalletId: 'w1' }
    expect(await prisma.card.findUnique({ where: { id: 'c1' } })).toMatchObject(
      owned
    )
    expect(
      await prisma.lightningAddress.findUnique({ where: { username: 'admin' } })
    ).toMatchObject(owned)
    expect(
      await prisma.invoice.findUnique({ where: { id: 'i1' } })
    ).toMatchObject(owned)
    expect(
      await prisma.nostrIdentity.findMany({
        select: { pubkey: true, isPrimary: true, label: true },
        orderBy: { pubkey: 'asc' }
      })
    ).toEqual([
      { pubkey: admin, isPrimary: true, label: 'Laptop' },
      { pubkey: member, isPrimary: true, label: null }
    ])

    // What needs that row: moving the primary to another key and back.
    const second = 'c'.repeat(64)
    await linkPubkeyToAccount(old.adminId, second)
    await setPrimaryIdentity(old.adminId, second)
    await setPrimaryIdentity(old.adminId, admin)
    expect(await resolveAccountByPubkey(second)).toMatchObject({
      id: old.adminId,
      primaryPubkey: admin
    })
  })

  it('replace of the core alone works too, and keeps the settings written here', async () => {
    await bootAndSignIn()
    const here = await signer()

    expect(await replace(only(['core']))).toMatchObject({ hadErrors: false })

    expect(await resolveAccountByPubkey(admin)).toMatchObject({
      id: old.adminId
    })
    expect(await signer()).toBe(here)
    expect(await prisma.settings.count({ where: { name: 'root' } })).toBe(1)
  })

  it('replace is refused, with what to do, when the admin registered a passkey here', async () => {
    const userId = await bootAndSignIn()
    await prisma.passkeyCredential.create({
      data: {
        id: 'k1',
        userId,
        publicKey: Buffer.from('k'),
        deviceType: 'multiDevice',
        rpId: 'x.test'
      }
    })

    await expect(replace()).rejects.toThrow(
      /passkeyCredential \(1\)\. On a new instance, delete those passkeys/
    )
    expect(await prisma.user.findMany({ select: { id: true } })).toEqual([
      { id: userId }
    ])
  })

  it('replace of the core is refused while an invoice here has an owner', async () => {
    const userId = await bootAndSignIn()
    await prisma.invoice.create({
      data: {
        id: 'i-here',
        bolt11: 'lnbc2',
        paymentHash: 'f'.repeat(64),
        amountSats: 1,
        description: '',
        purpose: 'LUD16_PAYMENT',
        userId,
        expiresAt: new Date('2026-01-01T00:00:00.000Z')
      }
    })

    await expect(replace(only(['core']))).rejects.toThrow(
      '1 invoice(s) here would lose their account and wallet'
    )
    expect(
      await prisma.invoice.findUnique({ where: { id: 'i-here' } })
    ).toMatchObject({ userId })
  })

  it('merge leaves a key where it is linked here, even when the backup has an account for it', async () => {
    const newId = await bootAndSignIn()
    await linkPubkeyToAccount(newId, member)

    await applyBackup(
      archive,
      backupImportRequestSchema.parse({ mode: 'merge' })
    )

    expect(await prisma.user.count()).toBe(2)
    expect(await resolveAccountByPubkey(member)).toMatchObject({ id: newId })
  })

  it('merge keeps the account that signed in, restores the others, and says so', async () => {
    const newId = await bootAndSignIn()

    const result = await applyBackup(
      archive,
      backupImportRequestSchema.parse({ mode: 'merge' })
    )

    expect(result.tables.users!.notes).toEqual([
      { id: `users:${old.adminId}`, reason: 'account-already-here' }
    ])
    expect(result.tables.proxyServiceConfig!.notes).toEqual([
      { id: 'proxyServiceConfig:default', reason: 'proxy-config-kept' }
    ])
    expect(await resolveAccountByPubkey(admin)).toMatchObject({ id: newId })
    expect(
      await prisma.nostrIdentity.findUnique({ where: { pubkey: member } })
    ).toMatchObject({ isPrimary: true })
  })
})
