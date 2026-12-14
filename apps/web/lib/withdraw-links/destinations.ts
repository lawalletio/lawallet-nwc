import type { WithdrawLink } from '@/lib/generated/prisma'
import { logger } from '@/lib/logger'
import {
  fetchDestinationMetadata,
  requestDestinationInvoice
} from '@/lib/proxy/lnurl'
import { prisma } from '@/lib/prisma'
import { resolveClaimWallet } from '@/lib/wallet/card-activation-onboarding'
import { driverForWallet } from '@/lib/wallet/drivers'
import { parseLightningAddress } from '@/lib/wallet/resolve-payment-route'
import { ClaimRejection } from './invoice'

function invoiceDescription(link: WithdrawLink): string {
  return link.description
    ? `Withdraw link: ${link.description}`
    : 'Withdraw link'
}

/**
 * Fetches an invoice for the link's exact amount from a Lightning Address.
 * Goes through the proxy's SSRF-pinned LNURL client (HTTPS only, private
 * ranges refused, DNS pinned, size and redirect caps); a same-instance
 * address is resolved locally.
 */
export async function invoiceFromAddress(
  link: WithdrawLink,
  rawAddress: string
): Promise<string> {
  const address = rawAddress
    .trim()
    .replace(/^lightning:/i, '')
    .toLowerCase()
  if (!parseLightningAddress(address)) {
    throw new ClaimRejection(
      'DESTINATION_FAILED',
      'That does not look like a Lightning Address (name@domain).'
    )
  }
  const amountMsats = link.amountSats * 1000
  try {
    const metadata = await fetchDestinationMetadata(address)
    if (
      amountMsats < metadata.minSendable ||
      amountMsats > metadata.maxSendable
    ) {
      throw new ClaimRejection(
        'DESTINATION_FAILED',
        `That address can't receive ${link.amountSats} sats.`
      )
    }
    const invoice = await requestDestinationInvoice({
      metadata,
      amountMsats,
      comment: invoiceDescription(link)
    })
    return invoice.bolt11
  } catch (err) {
    if (err instanceof ClaimRejection) throw err
    logger.info({ err: String(err) }, 'withdraw_link.address_failed')
    throw new ClaimRejection(
      'DESTINATION_FAILED',
      "We couldn't get an invoice from that Lightning Address."
    )
  }
}

/**
 * Makes an invoice on one of the signed-in claimer's own wallets (their
 * primary when none is named; one is created if they have no wallet yet).
 */
export async function invoiceFromOwnWallet(
  link: WithdrawLink,
  userId: string,
  walletId: string | undefined
): Promise<string> {
  const destinationId = await resolveClaimWallet({
    userId,
    explicitWalletId: walletId
  }).catch(() => {
    throw new ClaimRejection(
      'DESTINATION_FAILED',
      'That wallet is not one of yours or is not active.'
    )
  })
  if (!destinationId) {
    throw new ClaimRejection(
      'DESTINATION_FAILED',
      "We couldn't set up a wallet to receive this. Try a Lightning Address."
    )
  }
  if (destinationId === link.walletId) {
    throw new ClaimRejection(
      'SAME_WALLET',
      'This link is paid from that wallet. Choose another one.'
    )
  }
  const wallet = await prisma.remoteWallet.findUnique({
    where: { id: destinationId }
  })
  if (!wallet) {
    throw new ClaimRejection('DESTINATION_FAILED', 'Wallet not found.')
  }
  try {
    const { driver, config } = driverForWallet(wallet)
    const invoice = await driver.makeInvoice(config, {
      amountSats: link.amountSats,
      description: invoiceDescription(link)
    })
    return invoice.bolt11
  } catch (err) {
    logger.warn(
      { err, walletId: destinationId },
      'withdraw_link.own_wallet_invoice_failed'
    )
    throw new ClaimRejection(
      'DESTINATION_FAILED',
      "Your wallet couldn't create an invoice. Try again in a moment."
    )
  }
}
