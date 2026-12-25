import { prisma } from '@/lib/prisma'
import type { TransactionClient } from '@/lib/prisma-transaction'
import type { Prisma, ProxyServiceConfig } from '@/lib/generated/prisma'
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
 * then stay as they are until the transaction ends.
 */
export async function holdProxyConfig(
  tx: TransactionClient,
  row: ProxyServiceConfig
): Promise<boolean> {
  const held = await tx.$executeRaw`
    SELECT 1 FROM "ProxyServiceConfig"
     WHERE "id" = ${row.id}
       AND "enabled"
       AND "nwcCiphertext" = ${row.nwcCiphertext}
       AND "receiptNsecCiphertext" IS NOT DISTINCT FROM ${row.receiptNsecCiphertext}
       FOR SHARE
  `
  return held === 1
}

/**
 * Payments that hold the credential in place. One the payer paid but the wallet
 * has not confirmed (`sourcePaidAt` empty) does not: the way out may be exactly
 * to configure the wallet that received it.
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
