import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import {
  isPrivateNetworkAddress,
  pinnedRequest,
  type SafeAddress
} from '@/lib/proxy/lnurl'
import {
  couponClaimPreviewSchema,
  couponRefreshResponseSchema
} from '@/lib/validation/schemas'
import type { VoucherStatus } from '@/lib/validation/schemas'
import { ServiceUnavailableError } from '@/types/server/errors'
import { voucherStatusFromService } from '@/lib/vouchers/transition'
import { allowsInsecureServiceUrls, assertServiceUrl } from '@/lib/vouchers/url'
import { TIMED_OUT, waitAtMost } from '@/lib/wallet/payment-outcome'

const TIMEOUT_MS = 10_000
const MAX_RESPONSE_BYTES = 64 * 1024

export interface VoucherStatusReport {
  /** Null when the service reported a status this build doesn't recognise. */
  status: VoucherStatus | null
  claimedAt: Date | null
  expiresAt: Date | null
}

/**
 * Poll a coupon-manager service for a voucher's current status.
 *
 * Uses the protocol's `GET {claimUrl}?nonce=` preview, which is public,
 * non-consuming, and returns `200` with a `status` field for any known nonce
 * — so a `404` here means the service does not know the code, not that it is
 * spent.
 *
 * The URL comes from a third party stored in our database, which makes this a
 * textbook SSRF sink. It goes through the same resolve-check-pin dance as
 * outbound notification webhooks (`lib/remote-wallet-notifications/webhook.ts`)
 * rather than a bare `fetch`.
 */
export async function fetchVoucherStatus(input: {
  claimUrl: string
  nonce: string
}): Promise<VoucherStatusReport> {
  const url = assertServiceUrl(input.claimUrl, 'claimUrl')
  // The nonce is a bearer token. It has to ride in the query string because
  // that is what the protocol specifies; it must never reach a log.
  url.searchParams.set('nonce', input.nonce)

  const pinned = await resolveSafeAddress(url.hostname)
  const body = await get(url, pinned)
  const parsed = couponClaimPreviewSchema.safeParse(body)
  if (!parsed.success) {
    throw new ServiceUnavailableError(
      'Coupon service returned an unrecognized response'
    )
  }

  return {
    status: voucherStatusFromService(parsed.data.status),
    claimedAt: toDate(parsed.data.claimedAt),
    expiresAt: toDate(parsed.data.expiresAt)
  }
}

/** Accepts an ISO string or unix seconds, both of which services emit. */
function toDate(value: string | number | null | undefined): Date | null {
  if (value === null || value === undefined) return null
  const date =
    typeof value === 'number' ? new Date(value * 1000) : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

function get(url: URL, pinned: SafeAddress[]): Promise<unknown> {
  return send(url, pinned, 'GET')
}

async function send(
  url: URL,
  pinned: SafeAddress[],
  method: 'GET' | 'POST',
  payload?: { body: string; idempotencyKey: string }
): Promise<unknown> {
  const response = await pinnedRequest(url, pinned, {
    method,
    body: payload?.body,
    headers: {
      accept: 'application/json',
      'user-agent': 'LaWallet-Vouchers/1',
      ...(payload
        ? {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(payload.body),
            'idempotency-key': payload.idempotencyKey
          }
        : {})
    },
    timeoutMs: TIMEOUT_MS,
    maxBytes: MAX_RESPONSE_BYTES,
    label: 'Coupon service'
  }).catch(() => {
    throw new ServiceUnavailableError('Could not reach the coupon service')
  })
  if (response.status < 200 || response.status >= 300) {
    throw new ServiceUnavailableError(
      `Coupon service responded ${response.status}`
    )
  }
  try {
    return JSON.parse(response.body.toString('utf8'))
  } catch {
    throw new ServiceUnavailableError('Coupon service returned invalid JSON')
  }
}

export interface RefreshedVoucher {
  nonce: string
  couponId: string | null
  expiresAt: Date | null
  voucher: Record<string, unknown> | null
  /**
   * How the replacement describes itself. Mint-shaped responses carry these;
   * a service that omits them leaves the caller to fall back.
   */
  name: string | null
  description: string | null
  image: string | null
  benefit: unknown
}

/**
 * Swap a nonce for its replacement at the coupon-manager service.
 *
 * This is the one irreversible step in a transfer: it burns the sender's nonce
 * and mints a new one, and the response is the only place that new nonce ever
 * appears. Two consequences the caller must respect — persist the result
 * before acknowledging anything, and pass a stable `idempotencyKey` so a
 * retried call replays instead of burning twice.
 *
 * `refreshUrl` must come from our own record of the service, never from a
 * request body. See `lib/vouchers/transfer.ts`.
 */
export async function refreshVoucherAtService(input: {
  refreshUrl: string
  nonce: string
  idempotencyKey: string
}): Promise<RefreshedVoucher> {
  const url = assertServiceUrl(input.refreshUrl, 'refreshUrl')
  const pinned = await resolveSafeAddress(url.hostname)
  const body = JSON.stringify({ nonce: input.nonce })

  const raw = await send(url, pinned, 'POST', {
    body,
    idempotencyKey: input.idempotencyKey
  })
  const parsed = couponRefreshResponseSchema.safeParse(raw)
  if (!parsed.success) {
    throw new ServiceUnavailableError(
      'Coupon service returned an unrecognized refresh response'
    )
  }
  if (parsed.data.nonce === input.nonce) {
    // A service that hands back the same nonce has not swapped anything.
    // Storing it would leave both sides believing they hold the coupon.
    throw new ServiceUnavailableError(
      'Coupon service did not return a replacement nonce'
    )
  }

  return {
    nonce: parsed.data.nonce,
    couponId: parsed.data.couponId ?? null,
    expiresAt: toDate(parsed.data.expiresAt),
    voucher: (parsed.data.voucher as Record<string, unknown>) ?? null,
    name: parsed.data.name ?? null,
    description: parsed.data.description ?? null,
    image: parsed.data.image ?? null,
    benefit: parsed.data.coupon ?? null
  }
}

/**
 * Resolve once, reject every private answer, then pin the socket to the
 * address that passed. Closes the resolve-check-fetch rebinding gap while
 * keeping TLS hostname validation intact for the original host.
 */
async function resolveSafeAddress(hostname: string): Promise<SafeAddress[]> {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  const loopback =
    normalized === 'localhost' ||
    normalized.endsWith('.localhost') ||
    normalized.endsWith('.local')

  // Dev instances point `claimUrl` at a service on the same machine. That is
  // the one case where a private answer is expected rather than an attack.
  if (loopback && allowsInsecureServiceUrls()) {
    return [{ address: '127.0.0.1', family: 4 }]
  }
  if (loopback) {
    throw new ServiceUnavailableError(
      'Coupon service URL resolves to a private network'
    )
  }

  const family = isIP(normalized)
  // A name that fails to resolve is reported like one with no answers.
  const answers = family
    ? [{ address: normalized, family }]
    : await waitAtMost(
        lookup(normalized, { all: true, verbatim: true }).catch(() => []),
        TIMEOUT_MS
      )
  if (answers === TIMED_OUT) {
    throw new ServiceUnavailableError('Coupon service DNS lookup timed out')
  }
  const addresses: SafeAddress[] = answers.map(item => ({
    address: item.address,
    family: item.family as 4 | 6
  }))

  if (addresses.length === 0) {
    throw new ServiceUnavailableError('Coupon service URL does not resolve')
  }
  if (
    !allowsInsecureServiceUrls() &&
    addresses.some(address => isPrivateNetworkAddress(address.address))
  ) {
    throw new ServiceUnavailableError(
      'Coupon service URL resolves to a private network'
    )
  }
  return addresses
}
