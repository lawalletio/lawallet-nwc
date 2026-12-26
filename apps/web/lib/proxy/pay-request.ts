import { createHash } from 'node:crypto'
import type { Prisma } from '@/lib/generated/prisma'
import { prisma } from '@/lib/prisma'
import { getListenerConfig } from '@/lib/listener-config'
import { parseExactPaymentInvoice } from '@/lib/invoice-utils'
import { driverForWallet } from '@/lib/wallet/drivers'
import { ServiceUnavailableError, ValidationError } from '@/types/server/errors'
import { getActiveProxyConfig, holdProxyConfig } from './config'
import { calculateProxyAmounts, ceilDivide } from './money'
import { fetchDestinationMetadata } from './lnurl'
import { validateZapRequest } from './nostr'

function assertPayableProxyAmount(amountMsats: number, feeBps: number) {
  if (!Number.isSafeInteger(amountMsats) || amountMsats <= 0) {
    throw new ValidationError('Invalid payment amount')
  }
  const destinationAmountMsats =
    amountMsats -
    Number(ceilDivide(BigInt(amountMsats) * BigInt(feeBps), BigInt(10_000)))
  if (destinationAmountMsats <= 0) {
    throw new ValidationError('Amount is too small after proxy fee')
  }
}

export async function createProxyPayRequest(input: {
  username: string
  userId: string
  destination: string
  blockedHosts: string[]
  amountMsats: number
  comment?: string
  zapRequestJson?: string
}): Promise<{
  invoiceId: string
  proxyPaymentId: string
  bolt11: string
  paymentHash: string
}> {
  const [config, listener] = await Promise.all([
    getActiveProxyConfig(),
    getListenerConfig()
  ])
  if (!config || !listener.enabled) {
    throw new ServiceUnavailableError(
      'Deferred Lightning Address proxy is not available'
    )
  }

  assertPayableProxyAmount(input.amountMsats, config.row.feeBps)
  const amounts = calculateProxyAmounts(input.amountMsats, config.row.feeBps)
  const metadata = await fetchDestinationMetadata(input.destination, {
    blockedHosts: input.blockedHosts
  })
  if (
    amounts.destinationAmountMsats < metadata.minSendable ||
    amounts.destinationAmountMsats > metadata.maxSendable
  ) {
    throw new ValidationError('Amount is outside the destination range')
  }
  if (input.comment && input.comment.length > (metadata.commentAllowed ?? 0)) {
    throw new ValidationError(
      'Comment exceeds the destination comment allowance'
    )
  }

  const zap = input.zapRequestJson
    ? validateZapRequest({
        raw: input.zapRequestJson,
        amountMsats: input.amountMsats
      })
    : null
  if (zap && !config.receiptPrivateKey) {
    throw new ValidationError('Zap receipts are not configured')
  }

  const description = `Proxy payment to ${input.destination}`
  const descriptionHash = zap
    ? createHash('sha256').update(zap.canonicalJson).digest('hex')
    : undefined
  // Persist the canonical zap/fee/destination commitment before the external
  // wallet can issue a payer-facing invoice. A crash may leave a harmless
  // stale intent, but can never return an uncommitted NIP-57 invoice.
  // From here the intent counts as outstanding, so the wallet asked for the
  // invoice below is still the configured one when the payment settles.
  const intent = await prisma.$transaction(async tx => {
    if (!(await holdProxyConfig(tx, config.row))) {
      throw new ServiceUnavailableError(
        'The proxy configuration has just changed. Try again'
      )
    }
    return tx.proxyInvoiceIntent.create({
      data: {
        username: input.username,
        userId: input.userId,
        destination: input.destination,
        blockedHosts: input.blockedHosts,
        feeBps: config.row.feeBps,
        grossAmountMsats: BigInt(amounts.grossAmountMsats),
        serviceFeeMsats: BigInt(amounts.serviceFeeMsats),
        destinationAmountMsats: BigInt(amounts.destinationAmountMsats),
        comment: input.comment,
        zapRequest: zap
          ? (zap.event as unknown as Prisma.InputJsonValue)
          : undefined,
        zapRequestJson: zap?.canonicalJson,
        descriptionHash,
        expiresAt: new Date(Date.now() + 10 * 60 * 1000)
      }
    })
  })
  const { driver, config: walletConfig } = driverForWallet({
    userId: null,
    type: 'NWC',
    config: {
      connectionString: config.connectionString,
      mode: 'SEND_RECEIVE'
    }
  })
  // Whatever goes wrong from here to a checked invoice, the payer never gets
  // one, so the intent written above must not stay behind as outstanding.
  const mint = async () => {
    const made = await driver.makeInvoice(walletConfig, {
      amountMsats: input.amountMsats,
      description,
      descriptionHash
    })
    let decodedInvoice
    try {
      decodedInvoice = parseExactPaymentInvoice(made.bolt11)
    } catch {
      throw new ServiceUnavailableError(
        'Proxy wallet returned an invalid invoice'
      )
    }
    if (decodedInvoice.amountMsats !== input.amountMsats) {
      throw new ServiceUnavailableError(
        'Proxy wallet returned an invoice with the wrong amount'
      )
    }
    if (
      descriptionHash &&
      decodedInvoice.descriptionHash !== descriptionHash.toLowerCase()
    ) {
      throw new ServiceUnavailableError(
        'Proxy wallet did not commit the zap request into the invoice'
      )
    }
    if (!/^[0-9a-f]{64}$/.test(decodedInvoice.paymentHash)) {
      throw new ServiceUnavailableError(
        'Proxy wallet returned an invalid payment hash'
      )
    }
    if (
      made.paymentHash &&
      made.paymentHash.toLowerCase() !== decodedInvoice.paymentHash
    ) {
      throw new ServiceUnavailableError(
        'Proxy wallet returned inconsistent payment hashes'
      )
    }
    return { made, decodedInvoice }
  }
  const { made, decodedInvoice } = await mint().catch(async error => {
    await prisma.proxyInvoiceIntent
      .delete({ where: { id: intent.id } })
      .catch(() => {})
    throw error
  })
  const paymentHash = decodedInvoice.paymentHash
  const expiresAt = new Date(decodedInvoice.expiresAt)

  const invoiceMetadata = {
    username: input.username,
    destination: input.destination,
    proxy: true,
    ...(input.comment ? { comment: input.comment } : {})
  } as Prisma.InputJsonValue
  const destinationMetadata = metadata as unknown as Prisma.InputJsonValue
  const zapRequest = zap
    ? (zap.event as unknown as Prisma.InputJsonValue)
    : undefined

  return prisma.$transaction(async tx => {
    const invoice = await tx.invoice.create({
      data: {
        bolt11: made.bolt11,
        paymentHash,
        amountSats: Math.floor(input.amountMsats / 1000),
        amountMsats: BigInt(input.amountMsats),
        description,
        purpose: 'LUD16_PAYMENT',
        status: 'PENDING',
        userId: input.userId,
        expiresAt,
        metadata: invoiceMetadata
      }
    })
    const proxyPayment = await tx.proxyPayment.create({
      data: {
        invoiceId: invoice.id,
        username: input.username,
        destination: input.destination,
        blockedHosts: input.blockedHosts,
        destinationMetadata,
        feeBps: config.row.feeBps,
        grossAmountMsats: BigInt(amounts.grossAmountMsats),
        serviceFeeMsats: BigInt(amounts.serviceFeeMsats),
        destinationAmountMsats: BigInt(amounts.destinationAmountMsats),
        comment: input.comment,
        zapRequest,
        zapRequestJson: zap?.canonicalJson,
        status: 'PENDING_INBOUND'
      }
    })
    await tx.proxyInvoiceIntent.delete({ where: { id: intent.id } })
    return {
      invoiceId: invoice.id,
      proxyPaymentId: proxyPayment.id,
      bolt11: made.bolt11,
      paymentHash
    }
  })
}
