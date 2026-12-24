import { relayRefusal } from '@/lib/wallet/relay-guard'
import { createHash } from 'node:crypto'
import { NextRequest, NextResponse } from 'next/server'
import { LUD06CallbackSuccess } from '@/types/lnurl'
import { prisma } from '@/lib/prisma'
import {
  InternalServerError,
  NotFoundError,
  ServiceUnavailableError,
  ValidationError
} from '@/types/server/errors'
import {
  lud16CallbackQuerySchema,
  LUD12_MAX_COMMENT_LENGTH
} from '@/lib/validation/schemas'
import { validateQuery } from '@/lib/validation/middleware'
import { rateLimit, RateLimitPresets } from '@/lib/middleware/rate-limit'
import { isSelfCall } from '@/lib/proxy/self-call'
import { loadLud16Address } from '../../load-address'
import {
  LUD16_MAX_SENDABLE_MSATS,
  LUD16_MIN_SENDABLE_MSATS,
  MAX_INVOICE_AMOUNT_MSATS
} from '@/lib/lud16-limits'
import { resolveApiUrl } from '@/lib/public-url'
import { resolvePublicEndpoint } from '@/lib/public-url'
import {
  parseExactPaymentInvoice,
  type InvoiceMetadata
} from '@/lib/invoice-utils'
import type { Prisma } from '@/lib/generated/prisma'
import { logger } from '@/lib/logger'
import { resolveWalletRoute } from '@/lib/wallet/resolve-payment-route'
import { DriverError, driverForWallet } from '@/lib/wallet/drivers'
import {
  holdsProtectedBalance,
  readWalletBalance
} from '@/lib/wallet/last-balance'
import { eventBus } from '@/lib/events/event-bus'
import { getSettings } from '@/lib/settings'
import {
  createLncurlRemoteWallet,
  lncurlHealTarget,
  reviveDeadCourtesyWallet
} from '@/lib/wallet/lncurl-wallet'
import {
  bindPrimaryAddressToWallet,
  getPrimaryRemoteWalletForUser,
  syncPrimaryRemoteWalletFlag
} from '@/lib/wallet/primary-wallet'
import { createProxyPayRequest } from '@/lib/proxy/pay-request'
import { validateZapRequest } from '@/lib/proxy/nostr'
import { getZapReceiptCapability } from '@/lib/nostr/zap-receipts'

/**
 * `GET {callback}` — LUD-16 pay.
 *
 * Extracted verbatim from the route handler so the callback can dispatch more
 * than one action. The payment path itself is unchanged; that is what
 * `tests/integration/api/lud16.test.ts` guards.
 */
export default async function pay(
  req: NextRequest,
  username: string
): Promise<NextResponse> {
  if (!isSelfCall()) await rateLimit(req, RateLimitPresets.lud16Callback)

  const { amount, comment, nostr } = validateQuery(
    req.url,
    lud16CallbackQuerySchema
  )

  // LUD-12: sanitize the comment (defense in depth — schema enforces max length).
  // Strip control chars that some wallets might refuse in bolt11 descriptions.
  const sanitizedComment =
    comment
      ?.trim()
      .replace(/[\x00-\x1f\x7f]/g, '')
      .slice(0, LUD12_MAX_COMMENT_LENGTH) || undefined

  // The same loader as the metadata route, so /cb stays in lockstep with the
  // LUD-16 lookup.
  const lightningAddress = await loadLud16Address(username)

  if (!lightningAddress) {
    throw new NotFoundError('Lightning address not found')
  }

  let route
  try {
    route = resolveWalletRoute({
      mode: lightningAddress.mode,
      redirect: lightningAddress.redirect,
      remoteWallet: lightningAddress.remoteWallet
    })
  } catch (err) {
    // Corrupt/unreadable vault config is an upstream-unavailable wallet,
    // same as a driver failure during mint — not a 500 in our handler.
    if (err instanceof DriverError) {
      logger.error(
        { username, err: String(err) },
        'LUD16 wallet route resolution failed'
      )
      throw new ServiceUnavailableError('Wallet is currently unavailable')
    }
    throw err
  }

  if (route.kind === 'proxyAlias') {
    const amountMsats = Number(amount)
    if (!/^[1-9]\d*$/.test(amount) || !Number.isSafeInteger(amountMsats)) {
      throw new ValidationError('Invalid payment amount')
    }
    // The destination's own range is enforced by createProxyPayRequest before
    // it asks the proxy wallet for an invoice. This is the ceiling the
    // metadata route clamps that range to.
    if (amountMsats > MAX_INVOICE_AMOUNT_MSATS) {
      throw new ValidationError('Amount is outside the allowed range')
    }
    const [publicEndpoint, apiUrl] = await Promise.all([
      resolvePublicEndpoint(req),
      resolveApiUrl(req)
    ])
    const created = await createProxyPayRequest({
      username,
      userId: lightningAddress.user.id,
      destination: route.redirect,
      blockedHosts: [publicEndpoint.host, new URL(apiUrl).hostname],
      amountMsats,
      comment: sanitizedComment,
      zapRequestJson: nostr
    })
    logger.info(
      {
        invoiceId: created.invoiceId,
        proxyPaymentId: created.proxyPaymentId,
        username,
        paymentHash: created.paymentHash,
        amountMsats
      },
      'LUD-16 proxy invoice created'
    )
    eventBus.emit({ type: 'invoices:updated', timestamp: Date.now() })
    const verify = `${apiUrl}/api/lud16/${username}/verify/${created.paymentHash}`
    return NextResponse.json({
      pr: created.bolt11,
      routes: [],
      verify
    } satisfies LUD06CallbackSuccess)
  }

  // Enforce the advertised range before anything reaches a wallet: courtesy
  // revive, LNCurl provisioning and make_invoice all sit below this line.
  const amountMsats = Number(amount)
  if (!/^[1-9]\d*$/.test(amount) || !Number.isSafeInteger(amountMsats)) {
    throw new ValidationError('Invalid payment amount')
  }
  if (
    amountMsats < LUD16_MIN_SENDABLE_MSATS ||
    amountMsats > LUD16_MAX_SENDABLE_MSATS
  ) {
    throw new ValidationError('Amount is outside the allowed range')
  }

  // The listener archives a dead courtesy wallet and unlinks the primary
  // address to IDLE. Replace it before minting so a payer is not the only
  // path that notices — and so this callback can still collect.
  let mintRoute = route
  if (route.kind === 'idle' && lightningAddress.isPrimary) {
    try {
      const revived = await reviveDeadCourtesyWallet(lightningAddress.user.id)
      if (revived) {
        mintRoute = {
          kind: 'wallet',
          walletId: revived.id,
          type: revived.type,
          config: revived.config
        }
      }
    } catch (reviveErr) {
      logger.error(
        { username, err: String(reviveErr) },
        'LNCurl courtesy revive failed on invoice request'
      )
      throw new ServiceUnavailableError('Wallet is currently unavailable')
    }
  }

  // Lazy LNCurl self-heal: an address that can't currently route — no wallet
  // yet (e.g. signup with auto-create off), or a dead disposable wallet —
  // provisions a fresh LNCurl wallet NOW, on the real invoice request, when
  // the operator runs LNCurl + auto-recreate. This is what the metadata route
  // promised when it served a callback for such addresses instead of 404ing.
  if (mintRoute.kind === 'unconfigured') {
    const {
      lncurl_enabled,
      lncurl_auto_create,
      lncurl_auto_recreate,
      lncurl_server_url
    } = await getSettings([
      'lncurl_enabled',
      'lncurl_auto_create',
      'lncurl_auto_recreate',
      'lncurl_server_url'
    ])
    const heal = lncurlHealTarget(
      {
        mode: lightningAddress.mode,
        boundWallet: lightningAddress.remoteWallet
      },
      { lncurl_enabled, lncurl_auto_create, lncurl_auto_recreate }
    )
    if (heal) {
      try {
        const provisioned = await createLncurlRemoteWallet({
          userId: lightningAddress.user.id,
          previousWalletId: heal.previousWalletId ?? undefined,
          revokePrevious: heal.previousWalletId != null,
          serverUrl: lncurl_server_url || undefined
        })
        let bindingChanged = heal.previousWalletId != null
        // An address with no prior wallet to re-point needs an explicit
        // binding to the freshly minted wallet.
        if (
          lightningAddress.mode === 'CUSTOM_NWC' &&
          heal.previousWalletId == null
        ) {
          await prisma.lightningAddress.update({
            where: { username },
            data: { remoteWalletId: provisioned.id }
          })
          if (lightningAddress.isPrimary) {
            await syncPrimaryRemoteWalletFlag(lightningAddress.user.id)
          }
          bindingChanged = true
        }
        eventBus.emit({ type: 'listener:updated', timestamp: Date.now() })
        if (bindingChanged) {
          eventBus.emit({
            type: 'addresses:updated',
            timestamp: Date.now()
          })
          eventBus.emit({ type: 'users:updated', timestamp: Date.now() })
        }
        mintRoute = {
          kind: 'wallet',
          walletId: provisioned.id,
          type: provisioned.type,
          config: provisioned.config
        }
        logger.info(
          { username, walletId: provisioned.id },
          'LNCurl auto-heal provisioned wallet on invoice request'
        )
      } catch (healErr) {
        logger.error(
          { username, err: String(healErr) },
          'LNCurl auto-heal provisioning failed'
        )
        throw new ServiceUnavailableError('Wallet is currently unavailable')
      }
    }
  }

  if (mintRoute.kind !== 'wallet') {
    logger.info(
      { username, mode: lightningAddress.mode, reason: mintRoute.kind },
      'LUD16 callback rejected'
    )
    throw new NotFoundError('User not configured for payments')
  }

  // NIP-57 is intentionally unavailable while the listener is disabled:
  // without an authenticated settlement notification we cannot guarantee a
  // receipt will be published. Validate and commit the raw request before
  // asking the wallet to mint the payer-facing invoice.
  const zapCapability = nostr ? await getZapReceiptCapability() : null
  if (nostr && !zapCapability?.nip57) {
    throw new ServiceUnavailableError(
      zapCapability?.reason ?? 'NIP-57 zap receipts are unavailable'
    )
  }
  const zap = nostr ? validateZapRequest({ raw: nostr, amountMsats }) : null
  const descriptionHash = zap
    ? createHash('sha256').update(zap.canonicalJson).digest('hex')
    : undefined

  // Build the description — LUD-12 says the comment should be included
  // so the sender's note appears in the recipient's wallet history.
  const baseDescription = `Payment to @${username}`
  const description = sanitizedComment
    ? `${baseDescription}: ${sanitizedComment}`
    : baseDescription

  // Mint the invoice through the driver registry. The route carries a
  // `{ type, config }` resolved from the RemoteWallet (or synthesised from
  // a legacy NWC connection string), so this is wallet-type-agnostic.
  const amountSats = Math.floor(amountMsats / 1000)
  // The wallet that actually minted the invoice — it is the only one later
  // asked whether the invoice settled, so an LNCurl replacement below must
  // move it to the replacement wallet.
  let mintedWalletId: string | null = mintRoute.walletId ?? null
  let made
  try {
    const { driver, config } = driverForWallet({
      id: mintRoute.walletId ?? undefined,
      userId: lightningAddress.user.id,
      type: mintRoute.type,
      config: mintRoute.config
    })
    made = await driver.makeInvoice(config, {
      amountMsats,
      description,
      descriptionHash
    })
  } catch (err) {
    // Driver/transport failures (relay down, wallet rejected make_invoice,
    // corrupt config) shouldn't surface as a 500 — they're an upstream
    // dependency being unavailable, not a bug in our handler.
    if (err instanceof DriverError) {
      // Self-heal: LNCurl wallets are ephemeral/custodial, so a dead one is
      // expected. When the routed wallet is an LNCurl wallet and auto-recreate
      // is on, re-provision a fresh LNCurl wallet (revoking the dead one),
      // re-point the user's bindings, and retry the mint once.
      const provider = (mintRoute.config as { provider?: string } | null)
        ?.provider
      if (provider === 'lncurl') {
        const { lncurl_auto_recreate, lncurl_server_url } = await getSettings([
          'lncurl_auto_recreate',
          'lncurl_server_url'
        ])
        // The dead wallet is the address's bound wallet (CUSTOM_NWC) or the
        // user's primary one. Only this failure path needs the primary, so it
        // is read here rather than on every invoice request.
        const deadWalletId =
          lightningAddress.remoteWallet?.id ??
          (await getPrimaryRemoteWalletForUser(lightningAddress.user.id))?.id ??
          null

        // One failed make_invoice is not death. A wallet that still answers
        // get_balance is alive, and one that may hold funds is never swapped
        // out automatically — either way this payer just gets a 503.
        // A relay this server refuses is not a dead wallet: a replacement from
        // the same LNCurl server is refused too, one per payer request. A relay
        // that no longer resolves may be one that is gone.
        const refusal = relayRefusal(err)?.reason
        const replaceable =
          (!refusal || refusal === 'unresolved') &&
          lncurl_auto_recreate === 'true' &&
          deadWalletId != null &&
          (await isReplaceableLncurlWallet(deadWalletId))

        if (replaceable && deadWalletId) {
          try {
            const replacement = await createLncurlRemoteWallet({
              userId: lightningAddress.user.id,
              previousWalletId: deadWalletId,
              revokePrevious: true,
              serverUrl: lncurl_server_url || undefined
            })
            eventBus.emit({
              type: 'listener:updated',
              timestamp: Date.now()
            })
            eventBus.emit({
              type: 'addresses:updated',
              timestamp: Date.now()
            })
            eventBus.emit({ type: 'users:updated', timestamp: Date.now() })
            const { driver, config } = driverForWallet({
              id: replacement.id,
              userId: lightningAddress.user.id,
              type: replacement.type,
              config: replacement.config
            })
            made = await driver.makeInvoice(config, {
              amountMsats,
              description,
              descriptionHash
            })
            mintedWalletId = replacement.id
          } catch (recoveryErr) {
            logger.error(
              { username, err: String(recoveryErr) },
              'LNCurl auto-recreate recovery failed'
            )
            throw new ServiceUnavailableError('Wallet is currently unavailable')
          }
        } else {
          logger.error(
            { username, walletType: mintRoute.type, err: String(err) },
            'LUD16 invoice mint failed'
          )
          throw new ServiceUnavailableError('Wallet is currently unavailable')
        }
      } else {
        logger.error(
          { username, walletType: mintRoute.type, err: String(err) },
          'LUD16 invoice mint failed'
        )
        throw new ServiceUnavailableError('Wallet is currently unavailable')
      }
    } else {
      throw err
    }
  }

  const pr = made.bolt11
  if (!pr) {
    throw new InternalServerError('Failed to generate invoice')
  }

  if (
    zap &&
    made.amountMsats !== undefined &&
    made.amountMsats !== amountMsats
  ) {
    throw new ServiceUnavailableError(
      'Wallet returned an invoice with the wrong amount'
    )
  }

  // The wallet behind an address belongs to the address owner, who may be
  // the attacker: never trust its reported hash or amount. Decode the bolt11
  // (checksum + signature verified) and require it to be exactly the invoice
  // we asked for. Without this a wallet could hand back somebody else's
  // bolt11 and have its payment hash recorded against this address.
  let decoded: ReturnType<typeof parseExactPaymentInvoice>
  try {
    decoded = parseExactPaymentInvoice(pr)
  } catch (err) {
    logger.error(
      { username, err: String(err) },
      'LUD16 wallet returned an undecodable invoice'
    )
    throw new ServiceUnavailableError('Wallet returned an invalid invoice')
  }
  if (decoded.amountMsats !== amountMsats) {
    throw new ServiceUnavailableError(
      'Wallet returned an invoice with the wrong amount'
    )
  }
  if (
    made.paymentHash &&
    made.paymentHash.toLowerCase() !== decoded.paymentHash
  ) {
    throw new ServiceUnavailableError(
      'Wallet returned inconsistent payment hashes'
    )
  }
  if (descriptionHash && decoded.descriptionHash !== descriptionHash) {
    throw new ServiceUnavailableError(
      'Wallet did not commit the zap request into the invoice'
    )
  }
  const paymentHash = decoded.paymentHash
  const expiresAt = new Date(decoded.expiresAt)

  // Persist invoice to DB (required for LUD-21 verification).
  const metadata: InvoiceMetadata = {
    username,
    ...(sanitizedComment ? { comment: sanitizedComment } : {})
  }
  // Prisma's JSON column accepts plain objects; cast through its branded type.
  const metadataJson = metadata as unknown as Prisma.InputJsonValue
  const zapRequestJson = zap
    ? (zap.event as unknown as Prisma.InputJsonValue)
    : undefined
  const invoice = await persistLud16Invoice({
    paymentHash,
    userId: lightningAddress.user.id,
    remoteWalletId: mintedWalletId,
    create: {
      bolt11: pr,
      paymentHash,
      amountSats,
      amountMsats: BigInt(amountMsats),
      description,
      purpose: 'LUD16_PAYMENT',
      status: 'PENDING',
      userId: lightningAddress.user.id,
      remoteWalletId: mintedWalletId ?? undefined,
      zapRequest: zapRequestJson,
      zapRequestJson: zap?.canonicalJson,
      expiresAt,
      metadata: metadataJson
    },
    refresh: {
      bolt11: pr,
      description,
      amountMsats: BigInt(amountMsats),
      zapRequest: zapRequestJson,
      zapRequestJson: zap?.canonicalJson,
      expiresAt,
      metadata: metadataJson
    }
  })

  logger.info(
    {
      invoiceId: invoice.id,
      username,
      paymentHash,
      amountSats,
      hasComment: Boolean(sanitizedComment),
      remoteWalletId: mintedWalletId,
      zap: Boolean(zap)
    },
    'LUD-16 invoice created'
  )

  // Fan out to any SSE-connected clients (e.g. the owner's
  // /admin/addresses/[username] page) so their invoice feed refetches
  // without a manual refresh — same event used by `/api/invoices` so
  // the dashboard / wallet surfaces stay in sync too.
  eventBus.emit({ type: 'invoices:updated', timestamp: Date.now() })

  // Build LUD-21 verify URL. Polled directly by the sender's wallet, so it
  // must use this instance's API URL (the `endpoint` setting / request host),
  // not the public address `domain` — same reason as the `callback` above.
  const verify = `${await resolveApiUrl(req)}/api/lud16/${username}/verify/${paymentHash}`

  const response: LUD06CallbackSuccess = {
    pr,
    routes: [],
    verify
  }

  return NextResponse.json(response)
}

/**
 * Insert the freshly minted invoice. A payment hash that is already on file
 * is only accepted when it is a re-issue of the same address owner's PENDING
 * invoice from the same wallet (some wallets hand back the same invoice for
 * identical requests); anything else is a wallet replaying another invoice's
 * hash, and the existing row — its owner, wallet and status — is never
 * touched.
 */
async function persistLud16Invoice(input: {
  paymentHash: string
  userId: string
  remoteWalletId: string | null
  create: Prisma.InvoiceUncheckedCreateInput
  refresh: Prisma.InvoiceUncheckedUpdateManyInput
}) {
  try {
    return await prisma.invoice.create({ data: input.create })
  } catch (err) {
    if ((err as { code?: string } | null)?.code !== 'P2002') throw err
  }
  const existing = await prisma.invoice.findUnique({
    where: { paymentHash: input.paymentHash }
  })
  const sameIssuer =
    existing !== null &&
    existing.purpose === 'LUD16_PAYMENT' &&
    existing.status === 'PENDING' &&
    existing.userId === input.userId &&
    (existing.remoteWalletId ?? null) === input.remoteWalletId
  if (!existing || !sameIssuer) {
    logger.warn(
      {
        paymentHash: input.paymentHash,
        userId: input.userId,
        remoteWalletId: input.remoteWalletId
      },
      'LUD16 wallet returned a payment hash that belongs to another invoice'
    )
    throw new ServiceUnavailableError('Wallet returned an invalid invoice')
  }
  const refreshed = await prisma.invoice.updateMany({
    where: {
      id: existing.id,
      status: 'PENDING',
      userId: input.userId,
      remoteWalletId: input.remoteWalletId
    },
    data: input.refresh
  })
  if (refreshed.count === 0) {
    throw new ServiceUnavailableError('Wallet returned an invalid invoice')
  }
  return prisma.invoice.findUniqueOrThrow({ where: { id: existing.id } })
}

/**
 * True when the LNCurl wallet behind a failed make_invoice is safe to replace:
 * it no longer answers get_balance and it may not hold more than a few sats.
 */
async function isReplaceableLncurlWallet(walletId: string): Promise<boolean> {
  const wallet = await prisma.remoteWallet.findUnique({
    where: { id: walletId },
    select: {
      id: true,
      userId: true,
      type: true,
      config: true,
      lastBalanceSats: true,
      lastBalanceAt: true
    }
  })
  if (!wallet) return false
  const alive = await readWalletBalance(wallet).then(
    () => true,
    () => false
  )
  if (alive) {
    logger.warn({ walletId }, 'LNCurl replacement skipped: wallet answers')
    return false
  }
  if (await holdsProtectedBalance(wallet)) {
    logger.warn({ walletId }, 'LNCurl replacement skipped: wallet holds funds')
    return false
  }
  return true
}
