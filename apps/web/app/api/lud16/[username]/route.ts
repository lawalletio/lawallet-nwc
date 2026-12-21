import { LUD06Response } from '@/types/lnurl'
import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { withErrorHandling } from '@/types/server/error-handler'
import { NotFoundError } from '@/types/server/errors'
import { logger } from '@/lib/logger'
import {
  lud16UsernameParam,
  LUD12_MAX_COMMENT_LENGTH
} from '@/lib/validation/schemas'
import { validateParams } from '@/lib/validation/middleware'
import { withSelfCallDepth } from '@/lib/proxy/self-call'
import {
  LUD16_MAX_SENDABLE_MSATS,
  LUD16_MIN_SENDABLE_MSATS,
  MAX_INVOICE_AMOUNT_MSATS
} from '@/lib/lud16-limits'
import {
  resolvePublicEndpoint,
  resolveApiUrl,
  resolveAddressDomain
} from '@/lib/public-url'
import { LNURL_VERIFY_USERNAME } from '@/lib/domain-onboarding'
import {
  parseLightningAddress,
  resolveWalletRoute
} from '@/lib/wallet/resolve-payment-route'
import { getSettings } from '@/lib/settings'
import {
  findCourtesyReviveTarget,
  lncurlHealTarget
} from '@/lib/wallet/lncurl-wallet'
import {
  getLud16AvatarMetadataEntry,
  warmNostrProfileForLud16
} from '@/lib/nostr/lud16-avatar'
import { getActiveProxyConfig } from '@/lib/proxy/config'
import { getListenerConfig } from '@/lib/listener-config'
import {
  fetchDestinationMetadata,
  fetchDestinationPayRequest
} from '@/lib/proxy/lnurl'
import { resolveLocalDestination } from '@/lib/proxy/local-destination'
import { grossRangeForDestination } from '@/lib/proxy/money'
import { getAdvertisedZapReceiptCapability } from '@/lib/nostr/zap-receipts'
import {
  settlementAddress,
  settlementOptions
} from '@/lib/wallet/usdt-settlement'
import {
  PUBLIC_READ_CORS_HEADERS,
  publicReadOptions,
  withPublicReadCors
} from '@/lib/public-cors'

/**
 * Follows an ALIAS chain while it stays on this instance and returns the first
 * address that must actually be fetched. Returns null when the chain is
 * malformed or loops back on itself.
 *
 * ALIAS moves no money — it hands the payer the destination's own payRequest —
 * so a local alias cycle is a request amplifier rather than a payment loop.
 * That is why it is bounded here rather than by the forwarding hop counter.
 *
 * Locality is decided request-awarely: `req` is threaded through to
 * {@link resolveLocalDestination} so the instance is recognised as local
 * regardless of which DNS name the request arrived on (a custom
 * `endpoint`/`domain` plus a platform default host both route here). Without
 * it, an ALIAS pointing back at this same instance via an unconfigured host
 * slips past the visited set, is fetched over HTTPS, and re-enters this
 * handler — recursing once per level. The `MAX_ALIAS_HOPS` cap is
 * defence-in-depth: the visited set already terminates any local cycle, but
 * the cap bounds a chain of distinct local aliases to one DB read per hop.
 */
const MAX_ALIAS_HOPS = 16

/**
 * A payRequest is per address, never per payer, and wallets re-fetch it before
 * every payment, so a CDN may share it briefly. The amount, comment and zap
 * request only reach `/cb`, which is never cached. Errors carry no header (the
 * error handler builds its own response), so a 404 is not pinned at the edge.
 * The alias pass-through is left uncached: the remote may embed per-request
 * state in its callback.
 */
const PAY_REQUEST_CACHE_HEADERS = {
  'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=300'
}

async function followLocalAliases(
  redirect: string,
  from: string,
  req?: { headers: { get: (k: string) => string | null }; url?: string }
): Promise<string | null> {
  let address = redirect
  const seen = new Set<string>([from])
  for (let hop = 0; hop < MAX_ALIAS_HOPS; hop++) {
    if (!parseLightningAddress(address)) return null
    const local = await resolveLocalDestination(address, req)
    if (!local) return address // leaves this instance — fetch it for real
    if (seen.has(local.username)) return null // a -> b -> a
    seen.add(local.username)

    const next = await prisma.lightningAddress.findUnique({
      where: { username: local.username },
      select: { mode: true, redirect: true }
    })
    // Anything that is not another local alias is served by us directly, so
    // the caller fetches it once over loopback and the walk is finished.
    if (!next || next.mode !== 'ALIAS' || !next.redirect?.trim()) {
      return address
    }
    address = next.redirect.trim()
  }
  // A chain longer than the cap is suspicious rather than provably cyclic, so
  // refuse to proxy it rather than guessing at a remote target.
  return null
}

export const OPTIONS = publicReadOptions

const handleGet = withErrorHandling(
  withPublicReadCors(
    async (
      req: NextRequest,
      { params }: { params: Promise<{ username: string }> }
    ) => {
      // Deliberately not rate limited per IP: communities proxy
      // `/.well-known/lnurlp/*` from their own domain (the snippets in
      // `lib/domain-onboarding.ts`), so every payer of that domain arrives from
      // the proxy's one address and a per-IP budget would let a single client
      // close it for all of them. A lookup never mints a wallet or an invoice;
      // the callback, which wallets call directly, is where the limit is.

      const { username: _username } = validateParams(
        await params,
        lud16UsernameParam
      )
      const username = _username.trim().toLowerCase()

      logger.info({ username }, 'LUD16 lookup request')

      const probe = req.nextUrl.searchParams.get('probe')?.trim()
      if (username === LNURL_VERIFY_USERNAME && probe) {
        const { host, url } = await resolvePublicEndpoint(req)

        return NextResponse.json({
          status: 'OK',
          tag: 'payRequest',
          callback: `${url}/api/lud16/${LNURL_VERIFY_USERNAME}/cb?probe=${encodeURIComponent(probe)}`,
          minSendable: 1000,
          maxSendable: 1000,
          metadata: JSON.stringify([
            ['text/plain', `LaWallet LNURL verification for ${host}: ${probe}`]
          ])
        } as LUD06Response & { status: 'OK' })
      }

      // Load the address along with its bound RemoteWallet (CUSTOM_NWC). The
      // DEFAULT_NWC wallet is derived from the user's primary address below.
      // Must stay in lockstep with the /cb route's query so metadata and
      // callback can't disagree.
      const lightningAddress = await prisma.lightningAddress.findUnique({
        where: { username },
        include: {
          remoteWallet: {
            select: { id: true, type: true, config: true, status: true }
          },
          user: {
            select: {
              id: true,
              // pubkey drives the cached-Nostr-avatar embed in the payRequest
              // metadata below.
              pubkey: true,
              allowVouchers: true
            }
          }
        }
      })

      if (!lightningAddress) {
        throw new NotFoundError('Lightning address not found')
      }

      // UMA settlement (how Tether Wallet pays `user@tether.me`): the payer asks
      // this same URL for the on-chain address of an advertised layer/asset and
      // reads it from `pr`. Answered before the lightning route checks, so an
      // address takes USDT whatever its lightning setup. Never cached: a changed
      // address must not keep serving the old one.
      const layer = req.nextUrl.searchParams.get('settlementLayer')
      if (layer) {
        const pr = settlementAddress(
          lightningAddress,
          layer,
          req.nextUrl.searchParams.get('settlementAsset')
        )
        if (!pr) throw new NotFoundError('Settlement option not offered')
        logger.info({ username, layer }, 'LUD16 settlement address served')
        return NextResponse.json({ pr, routes: [] })
      }

      const route = resolveWalletRoute({
        mode: lightningAddress.mode,
        redirect: lightningAddress.redirect,
        remoteWallet: lightningAddress.remoteWallet
      })

      // IDLE is a dead end when the holder disabled the address. A courtesy
      // LNCurl wallet archived by the listener also lands here (the primary
      // link is cleared). Promise a callback and replace the wallet on /cb
      // when auto-recreate is on — a bare lookup still does not mint.
      if (route.kind === 'idle') {
        const revivable =
          lightningAddress.isPrimary &&
          (await findCourtesyReviveTarget(
            lightningAddress.user.id,
            lightningAddress
          ))
        if (revivable) {
          logger.info(
            { username, mode: lightningAddress.mode },
            'LUD16 lookup deferred courtesy wallet replacement'
          )
        } else {
          logger.info(
            { username, mode: lightningAddress.mode, reason: route.kind },
            'LUD16 lookup rejected'
          )
          throw new NotFoundError('User not configured for payments')
        }
      }

      // `unconfigured` (no usable wallet) normally 404s too — UNLESS the operator
      // runs LNCurl with auto-recreate, in which case we promise a callback and
      // defer provisioning to /cb (so a bare lookup never mints a wallet). Stays
      // in lockstep with the /cb route, which performs the actual heal.
      if (route.kind === 'unconfigured') {
        const settings = await getSettings([
          'lncurl_enabled',
          'lncurl_auto_create',
          'lncurl_auto_recreate'
        ])
        const heal = lncurlHealTarget(
          {
            mode: lightningAddress.mode,
            boundWallet: lightningAddress.remoteWallet
          },
          settings
        )
        if (!heal) {
          logger.info(
            { username, mode: lightningAddress.mode, reason: route.kind },
            'LUD16 lookup rejected'
          )
          throw new NotFoundError('User not configured for payments')
        }
        logger.info(
          { username, mode: lightningAddress.mode },
          'LUD16 lookup served via LNCurl auto-heal (deferred provisioning)'
        )
      }

      // ALIAS: proxy the remote address's LUD-16 response verbatim. We return
      // the remote's `callback` / `verify` URLs as-is, so the sender's wallet
      // will POST directly to the aliased server on the next step — our /cb
      // route is never hit for alias addresses. Proxying (vs. HTTP redirect)
      // is the most compatible with wallets that don't follow 3xx on JSON.
      if (route.kind === 'alias') {
        // An alias pointing at another LOCAL alias used to be proxied over HTTP
        // back into this same route, so `a -> b -> a` recursed until the 5s
        // timeout unwound, pinning one request per level — reachable by anyone
        // who knew the address. Local hops are followed in the database with a
        // visited set instead, so only the final off-instance hop is fetched.
        const target = await followLocalAliases(route.redirect, username, req)
        if (!target) throw new NotFoundError('Alias target is invalid')

        try {
          const body = await fetchDestinationPayRequest(target)
          logger.info({ username, target }, 'LUD16 alias proxied')
          return NextResponse.json(body as LUD06Response)
        } catch (err) {
          logger.warn(
            {
              username,
              target,
              error: err instanceof Error ? err.message : String(err)
            },
            'LUD16 alias fetch failed'
          )
          throw new NotFoundError('Alias target not reachable')
        }
      }

      if (route.kind === 'proxyAlias') {
        const [proxy, listener] = await Promise.all([
          getActiveProxyConfig(),
          getListenerConfig()
        ])
        if (!proxy || !listener.enabled) {
          throw new NotFoundError('Deferred payment proxy is not configured')
        }
        const parsed = parseLightningAddress(route.redirect)
        const [{ host }, apiUrl, addressDomain] = await Promise.all([
          resolvePublicEndpoint(req),
          resolveApiUrl(req),
          resolveAddressDomain(req)
        ])
        // Kept for the *remote* SSRF checks and snapshotted onto the payment.
        // A destination on this instance no longer reaches those checks:
        // `fetchDestinationMetadata` serves it over loopback instead, and loops
        // are handled by cycle detection plus the forwarding hop counter.
        // Both hostnames point back here, so both are blocked.
        const blockedHosts = [host, addressDomain, new URL(apiUrl).hostname]
        if (!parsed) {
          throw new NotFoundError('Proxy target is invalid')
        }
        let remote
        try {
          remote = await fetchDestinationMetadata(route.redirect, {
            blockedHosts
          })
        } catch (err) {
          logger.warn(
            { username, destination: route.redirect, err },
            'LUD16 proxy metadata fetch failed'
          )
          throw new NotFoundError('Proxy target not reachable')
        }
        const range = grossRangeForDestination(
          remote.minSendable,
          remote.maxSendable,
          proxy.row.feeBps
        )
        const callback = `${apiUrl}/api/lud16/${username}/cb`
        const feePercent = (proxy.row.feeBps / 100).toFixed(2)
        const metadata: [string, string][] = [
          ['text/identifier', `${username}@${addressDomain}`],
          [
            'text/plain',
            `Payment to ${route.redirect} via LaWallet proxy (${feePercent}% service fee)`
          ]
        ]
        try {
          const remoteEntries = JSON.parse(remote.metadata) as unknown
          if (Array.isArray(remoteEntries)) {
            for (const entry of remoteEntries) {
              if (
                Array.isArray(entry) &&
                typeof entry[0] === 'string' &&
                entry[0].startsWith('image/') &&
                typeof entry[1] === 'string'
              ) {
                metadata.push([entry[0], entry[1]])
              }
            }
          }
        } catch {
          // Remote metadata images are optional; local identifiers remain valid.
        }

        return NextResponse.json(
          {
            status: 'OK',
            tag: 'payRequest',
            callback,
            ...range,
            // `Invoice.amountSats` is an int4; /cb rejects anything above it.
            maxSendable: Math.min(range.maxSendable, MAX_INVOICE_AMOUNT_MSATS),
            metadata: JSON.stringify(metadata),
            commentAllowed: Math.min(
              LUD12_MAX_COMMENT_LENGTH,
              remote.commentAllowed ?? 0
            ),
            ...(proxy.row.receiptPubkey && proxy.receiptPrivateKey
              ? {
                  allowsNostr: true,
                  nostrPubkey: proxy.row.receiptPubkey
                }
              : {}),
            ...settlementOptions(lightningAddress)
          } as LUD06Response,
          { headers: PAY_REQUEST_CACHE_HEADERS }
        )
      }

      // route.kind === 'wallet' — return our own LUD-16 so /cb can mint an
      // invoice through the resolved wallet's driver.
      //
      // `addressDomain` labels the address in the metadata (the `domain` setting
      // — what payer wallets display), but the `callback` is fetched directly by
      // the sender's wallet, so it must point at this instance's API URL (the
      // `endpoint` setting / request host) — NOT the `domain`, which need not
      // serve the API. Mirrors the card `/scan` fix; without it, payments to
      // `user@domain` fail when the domain doesn't serve the API.
      //
      // Embed the user's cached Nostr avatar (kind:0) as a base64 image so payer
      // wallets show it next to the address — the same shape lacrypta.ar serves.
      // Read-only from the local cache (never blocks on a relay); `warm` kicks the
      // profile fetch the first time so the next payRequest can include it.
      // NOTE: the `/cb` route mints with a plain description (no description-hash
      // of this metadata), so enriching it here has no effect on invoice minting.
      const pubkey = lightningAddress.user.pubkey
      const [addressDomain, apiUrl, zapCapability, avatarEntry] =
        await Promise.all([
          resolveAddressDomain(req),
          resolveApiUrl(req),
          getAdvertisedZapReceiptCapability(),
          pubkey ? getLud16AvatarMetadataEntry(pubkey) : null
        ])
      const callback = `${apiUrl}/api/lud16/${username}/cb`
      if (pubkey && !avatarEntry) warmNostrProfileForLud16(pubkey)

      const metadata: [string, string][] = [
        ['text/identifier', `${username}@${addressDomain}`],
        ['text/plain', `Payment to @${username} on ${addressDomain}`],
        ...(avatarEntry ? [avatarEntry] : [])
      ]

      return NextResponse.json(
        {
          status: 'OK',
          tag: 'payRequest',
          callback,
          minSendable: LUD16_MIN_SENDABLE_MSATS,
          maxSendable: LUD16_MAX_SENDABLE_MSATS,
          metadata: JSON.stringify(metadata),
          // LUD-12: declare the max comment length we accept on the callback.
          // See: https://github.com/lnurl/luds/blob/luds/12.md
          commentAllowed: LUD12_MAX_COMMENT_LENGTH,
          payerData: {
            name: { mandatory: false },
            email: { mandatory: false }
          },
          ...(zapCapability.nip57
            ? {
                allowsNostr: true,
                nostrPubkey: zapCapability.receiptPubkey!
              }
            : {}),
          // Advertised only when the owner opted in. Absent reads as "don't send
          // me coupons", which is the right default for an anonymous write
          // surface — see the `allowVouchers` column comment.
          ...(lightningAddress.user.allowVouchers
            ? { allowVouchers: true }
            : {}),
          ...settlementOptions(lightningAddress)
        } as LUD06Response,
        { headers: PAY_REQUEST_CACHE_HEADERS }
      )
    }
  ),
  { headers: PUBLIC_READ_CORS_HEADERS }
)

export const GET = withSelfCallDepth(handleGet)
