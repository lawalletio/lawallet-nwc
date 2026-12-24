import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import {
  isPrivateNetworkAddress,
  pinnedRequest,
  type SafeAddress
} from '@/lib/proxy/lnurl'
import { withTimeout } from '@/lib/wallet/payment-outcome'

const FETCH_TIMEOUT_MS = 7000
const TIMEOUT_MS = 10_000
const MAX_RESPONSE_BYTES = 32 * 1024

export interface WebhookResponse {
  status: number
  body: string
}

/**
 * POST to a public HTTPS endpoint after resolving and pinning its address.
 * This protects notification webhooks from DNS rebinding and private-network
 * access while preserving TLS validation for the configured hostname.
 */
export async function postNotificationWebhook(input: {
  url: string
  requestId: string
  eventKey: string
  body: string
}): Promise<WebhookResponse> {
  const url = new URL(input.url)
  if (url.protocol !== 'https:' || !url.hostname) {
    throw new Error('Webhook URL must use HTTPS')
  }
  if (url.username || url.password) {
    throw new Error('Webhook URL must not contain credentials')
  }
  const pinned = await resolveSafeAddress(url.hostname)
  const response = await pinnedRequest(url, pinned, {
    method: 'POST',
    body: input.body,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(input.body),
      'idempotency-key': input.requestId,
      'x-lawallet-event': input.eventKey,
      'user-agent': 'LaWallet-RemoteWallet-Notifications/1'
    },
    timeoutMs: TIMEOUT_MS,
    maxBytes: MAX_RESPONSE_BYTES,
    label: 'Webhook'
  })
  return { status: response.status, body: response.body.toString('utf8') }
}

async function resolveSafeAddress(hostname: string): Promise<SafeAddress> {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (
    normalized === 'localhost' ||
    normalized.endsWith('.localhost') ||
    normalized.endsWith('.local')
  ) {
    throw new Error('Webhook URL resolves to a private network')
  }
  const family = isIP(normalized)
  const addresses: SafeAddress[] = family
    ? [{ address: normalized, family: family as 4 | 6 }]
    : (
        await withTimeout(
          lookup(normalized, { all: true, verbatim: true }),
          FETCH_TIMEOUT_MS,
          'Webhook DNS lookup timed out'
        )
      ).map(item => ({
        address: item.address,
        family: item.family as 4 | 6
      }))
  if (
    addresses.length === 0 ||
    addresses.some(address => isPrivateNetworkAddress(address.address))
  ) {
    throw new Error('Webhook URL resolves to a private network')
  }
  return addresses[0]
}
