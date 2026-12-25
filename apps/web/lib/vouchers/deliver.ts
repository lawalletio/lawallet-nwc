import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import {
  isPrivateNetworkAddress,
  pinnedRequest,
  type SafeAddress
} from '@/lib/proxy/lnurl'
import { ServiceUnavailableError, ValidationError } from '@/types/server/errors'
import { voucherTransferResponseSchema } from '@/lib/validation/schemas'
import { allowsInsecureServiceUrls } from '@/lib/vouchers/url'
import { isLocalHost } from '@/lib/public-url-utils'
import { TIMED_OUT, waitAtMost } from '@/lib/wallet/payment-outcome'

const TIMEOUT_MS = 10_000
const MAX_RESPONSE_BYTES = 32 * 1024

export type DeliveryOutcome =
  | { status: 'ACCEPTED' }
  | { status: 'ERROR'; reason: string }
  /** The voucher was posted and no usable answer came back. */
  | { status: 'UNKNOWN'; reason: string }

/**
 * Hand a voucher to a lightning address.
 *
 * Resolves the recipient's LUD-16 payRequest, checks it advertises
 * `allowVouchers`, and POSTs the coupon to the callback **it** named — the
 * recipient's own document is the only acceptable source for that URL.
 *
 * Throws only while the voucher is still here. Once it is posted the recipient
 * may have taken it, so a lost answer is the `UNKNOWN` outcome, not an error.
 *
 * Both hops go through the same resolve-check-pin discipline as every other
 * outbound call in this codebase: the address is user-supplied, so this is an
 * SSRF sink whether or not the payload looks harmless.
 */
export async function deliverVoucher(input: {
  address: string
  nonce: string
  voucherEvent: unknown
  comment?: string
}): Promise<DeliveryOutcome> {
  const [name, host] = input.address.split('@')
  if (!name || !host) {
    throw new ValidationError('Recipient must be a lightning address')
  }
  if (!input.voucherEvent) {
    // Without the signed event the recipient has nothing to verify, and a
    // spec-compliant one will refuse. Fail here with a reason the sender can
    // act on rather than surfacing their refusal.
    throw new ValidationError(
      'This voucher has no signed event, so it cannot be transferred'
    )
  }

  // Scheme follows the *host*, not the environment. Forcing http in dev makes
  // a dev build unable to talk to any real domain: the request meets an
  // https redirect and the body that comes back is not JSON.
  const scheme = isLocalHost(host) ? 'http' : 'https'
  const payRequestUrl = new URL(
    `${scheme}://${host}/.well-known/lnurlp/${encodeURIComponent(name)}`
  )
  const payRequest = (await pinnedJsonRequest(payRequestUrl, 'GET')) as {
    tag?: string
    callback?: string
    allowVouchers?: boolean
  }

  if (payRequest?.tag !== 'payRequest' || !payRequest.callback) {
    throw new ValidationError('Recipient is not a lightning address')
  }
  if (payRequest.allowVouchers !== true) {
    throw new ValidationError('Recipient does not accept vouchers')
  }

  const callback = new URL(payRequest.callback)
  if (callback.protocol !== 'https:' && !isLocalHost(callback.host)) {
    throw new ValidationError('Recipient callback must use https')
  }

  // Outside the `try`: a callback host we refuse or cannot resolve means the
  // voucher was never posted.
  const pinned = await resolveSafeAddress(callback.hostname)
  let answer: unknown
  try {
    answer = await pinnedJsonRequest(
      callback,
      'POST',
      {
        action: 'voucher',
        nonce: input.nonce,
        voucher: input.voucherEvent,
        ...(input.comment ? { comment: input.comment } : {})
      },
      pinned
    )
  } catch (err) {
    return {
      status: 'UNKNOWN',
      reason: err instanceof Error ? err.message : String(err)
    }
  }

  const parsed = voucherTransferResponseSchema.safeParse(answer)
  return parsed.success
    ? parsed.data
    : {
        status: 'UNKNOWN',
        reason: 'Recipient returned an unrecognized response'
      }
}

/**
 * A JSON request that resolves, rejects private answers, then pins the socket
 * to the address that passed — the outbound discipline every voucher call has
 * to clear, since every one of these hostnames comes from user input.
 *
 * Exported so `sender.ts` shares this implementation instead of adding a
 * third bare `fetch`.
 */
export async function pinnedJsonRequest(
  url: URL,
  method: 'GET' | 'POST',
  payload?: unknown,
  /** The checked addresses, when the caller already resolved the host. */
  resolved?: SafeAddress[]
): Promise<unknown> {
  const pinned = resolved ?? (await resolveSafeAddress(url.hostname))
  const body = payload === undefined ? undefined : JSON.stringify(payload)
  const response = await pinnedRequest(url, pinned, {
    method,
    body,
    headers: {
      accept: 'application/json',
      'user-agent': 'LaWallet-Vouchers/1',
      ...(body
        ? {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(body)
          }
        : {})
    },
    timeoutMs: TIMEOUT_MS,
    maxBytes: MAX_RESPONSE_BYTES,
    label: 'Recipient'
  }).catch(() => {
    throw new ServiceUnavailableError('Could not reach the recipient')
  })
  try {
    return JSON.parse(response.body.toString('utf8'))
  } catch {
    throw new ServiceUnavailableError('Recipient returned invalid JSON')
  }
}

/** Resolve once, reject private answers, pin the socket to what passed. */
async function resolveSafeAddress(hostname: string): Promise<SafeAddress[]> {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  const loopback =
    normalized === 'localhost' ||
    normalized.endsWith('.localhost') ||
    normalized.endsWith('.local')

  // Two instances on one dev machine is the normal way to try this out.
  if (loopback && allowsInsecureServiceUrls()) {
    return [{ address: '127.0.0.1', family: 4 }]
  }
  if (loopback) {
    throw new ServiceUnavailableError(
      'Recipient address resolves to a private network'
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
    throw new ServiceUnavailableError('Recipient DNS lookup timed out')
  }
  const addresses: SafeAddress[] = answers.map(item => ({
    address: item.address,
    family: item.family as 4 | 6
  }))

  if (addresses.length === 0) {
    throw new ServiceUnavailableError('Recipient address does not resolve')
  }
  if (
    !allowsInsecureServiceUrls() &&
    addresses.some(address => isPrivateNetworkAddress(address.address))
  ) {
    throw new ServiceUnavailableError(
      'Recipient address resolves to a private network'
    )
  }
  return addresses
}
