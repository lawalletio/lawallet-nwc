import { prisma } from '@/lib/prisma'
import type { TransactionClient } from '@/lib/prisma-transaction'
import { Prisma, type ProxyServiceConfig } from '@/lib/generated/prisma'
import { decryptProxySecret } from './vault'
import { PROXY_CONFIG_ID } from './constants'

export interface ActiveProxyConfig {
  row: ProxyServiceConfig
  connectionString: string
  receiptPrivateKey: string | null
}

export async function getProxyConfig(): Promise<ProxyServiceConfig | null> {
  return prisma.proxyServiceConfig.findUnique({
    where: { id: PROXY_CONFIG_ID }
  })
}

/** Non-sensitive feature flag used by address configuration surfaces. */
export async function isProxyEnabled(): Promise<boolean> {
  const config = await prisma.proxyServiceConfig.findUnique({
    where: { id: PROXY_CONFIG_ID },
    select: { enabled: true }
  })
  return config?.enabled ?? false
}

export async function getActiveProxyConfig(): Promise<ActiveProxyConfig | null> {
  const row = await getProxyConfig()
  if (!row?.enabled || !row.nwcCiphertext) return null
  return decryptConfig(row)
}

/**
 * Existing paid settlements continue while new proxy intake is disabled.
 * A stored credential cannot be changed while such rows exist, so this snapshot
 * is stable for the lifetime of every outstanding payment. An `EXPIRED` payment
 * is not outstanding: one that comes back to life has to be confirmed by the
 * wallet configured now before it is forwarded.
 */
export async function getProxySettlementConfig(): Promise<ActiveProxyConfig | null> {
  const row = await getProxyConfig()
  if (!row?.nwcCiphertext) return null
  return decryptConfig(row)
}

/**
 * First statement of a transaction (read committed) that replaces the
 * configuration: it waits for the invoices being issued under the current one,
 * and holds back new ones until it ends. Count the outstanding payments and
 * read the row after it. The row may not exist, so writers also exclude each
 * other through an advisory lock.
 */
export async function lockProxyConfig(tx: TransactionClient): Promise<void> {
  await tx.$executeRaw`
    SELECT pg_advisory_xact_lock(hashtextextended('proxy-service-config', 0))
  `
  await tx.$executeRaw`
    SELECT 1 FROM "ProxyServiceConfig" WHERE "id" = ${PROXY_CONFIG_ID} FOR UPDATE
  `
}

/**
 * Whether new payments are still taken with the credentials in `row`, which
 * then stay as they are until the transaction ends. Call it before the
 * transaction locks anything else.
 */
export function holdProxyConfig(
  tx: TransactionClient,
  row: ProxyServiceConfig
): Promise<boolean> {
  return hold(
    tx,
    row,
    Prisma.sql`
      AND "enabled"
      AND "receiptNsecCiphertext" IS NOT DISTINCT FROM ${row.receiptNsecCiphertext}`
  )
}

/** The same for the wallet alone, with the proxy on or off. */
export function holdProxyWallet(
  tx: TransactionClient,
  row: ProxyServiceConfig
): Promise<boolean> {
  return hold(tx, row, Prisma.empty)
}

async function hold(
  tx: TransactionClient,
  row: ProxyServiceConfig,
  unchanged: Prisma.Sql
): Promise<boolean> {
  // Behind a change that is already waiting. Row locks do not queue that way:
  // payers that overlap would keep the change waiting for as long as they come.
  await tx.$executeRaw`
    SELECT pg_advisory_xact_lock_shared(hashtextextended('proxy-service-config', 0))
  `
  const held = await tx.$executeRaw`
    SELECT 1 FROM "ProxyServiceConfig"
     WHERE "id" = ${row.id}
       AND "nwcCiphertext" = ${row.nwcCiphertext}
       ${unchanged}
       FOR SHARE
  `
  return held === 1
}

/**
 * Payments that hold the credential in place. One the payer paid but the wallet
 * has not confirmed (`sourcePaidAt` empty) does not: the way out may be exactly
 * to configure the wallet that received it. A worker may be asking the wallet
 * about it right then, so its answer is kept only under `holdProxyWallet`.
 */
function outstandingWhere(): Prisma.ProxyPaymentWhereInput {
  return {
    status: { notIn: ['COMPLETED', 'EXPIRED'] },
    NOT: {
      sourcePaidAt: null,
      invoice: { status: 'PAID' },
      OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lt: new Date() } }]
    }
  }
}

/**
 * Intents first: one becomes a payment in a single transaction, so an intent
 * that is already gone is a payment the second count sees.
 */
export async function countOutstandingProxyPayments(
  client: TransactionClient
): Promise<number> {
  const intents = await client.proxyInvoiceIntent.count({
    where: { expiresAt: { gt: new Date() } }
  })
  return (
    intents + (await client.proxyPayment.count({ where: outstandingWhere() }))
  )
}

function decryptConfig(row: ProxyServiceConfig): ActiveProxyConfig {
  if (!row.nwcCiphertext) {
    throw new Error('Proxy NWC credential is not configured')
  }
  return {
    row,
    connectionString: decryptProxySecret(row.nwcCiphertext, row.id, 'nwc'),
    receiptPrivateKey: row.receiptNsecCiphertext
      ? decryptProxySecret(row.receiptNsecCiphertext, row.id, 'receipt-nsec')
      : null
  }
}
