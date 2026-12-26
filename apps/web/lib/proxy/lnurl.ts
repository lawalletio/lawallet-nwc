import { lookup } from 'node:dns/promises'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { BlockList, isIP, type LookupFunction } from 'node:net'
import type { IncomingHttpHeaders, OutgoingHttpHeaders } from 'node:http'
import { z } from 'zod'
import {
  extractPaymentHash,
  parseExactPaymentInvoice
} from '@/lib/invoice-utils'
import { parseLightningAddress } from '@/lib/wallet/resolve-payment-route'
import { withTimeout } from '@/lib/wallet/payment-outcome'
import { isDestinationInvoiceAmountAcceptable } from './money'
import { resolveLocalDestination, resolveSelfOrigin } from './local-destination'
import { remoteHopHeaders, selfCallHeaders } from './self-call'

const MAX_RESPONSE_BYTES = 64 * 1024
const FETCH_TIMEOUT_MS = 7000
const MAX_REDIRECTS = 3
// Room for one SYN retransmit before the next address is tried.
const CONNECT_ATTEMPT_TIMEOUT_MS = 2000
const MAX_CONNECT_ADDRESSES = 4
// What `Content-Encoding` can really mean. Some servers put a charset or
// another label there on a plain body.
const CONTENT_CODINGS = ['gzip', 'x-gzip', 'deflate', 'br', 'zstd', 'compress']
const blockedNetworks = new BlockList()
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  // Azure's platform endpoint: a public number, answered inside the host.
  ['168.63.129.16', 32],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4]
] as const) {
  blockedNetworks.addSubnet(network, prefix, 'ipv4')
}
// IPv6 is the other way round: only global unicast, and the well-known NAT64
// prefix an IPv6-only network reaches IPv4 hosts through, is public at all.
const publicIpv6 = new BlockList()
publicIpv6.addSubnet('2000::', 3, 'ipv6')
publicIpv6.addSubnet('64:ff9b::', 96, 'ipv6')
// Inside global unicast: benchmarking, ORCHID (two) and documentation (two).
for (const [network, prefix] of [
  ['2001:2::', 48],
  ['2001:10::', 28],
  ['2001:20::', 28],
  ['2001:db8::', 32],
  ['3fff::', 20]
] as const) {
  blockedNetworks.addSubnet(network, prefix, 'ipv6')
}

const payMetadataSchema = z.object({
  status: z.string().optional(),
  reason: z.string().optional(),
  tag: z.literal('payRequest'),
  callback: z.string().url(),
  minSendable: z.number().int().positive(),
  maxSendable: z.number().int().positive(),
  metadata: z.string().default('[]'),
  commentAllowed: z.number().int().nonnegative().optional(),
  allowsNostr: z.boolean().optional(),
  allowVouchers: z.boolean().optional(),
  nostrPubkey: z.string().optional()
})

export type ProxyLnurlMetadata = z.infer<typeof payMetadataSchema>

export async function fetchDestinationMetadata(
  address: string,
  options: { blockedHosts?: string[] } = {}
): Promise<ProxyLnurlMetadata> {
  return (await fetchPayRequest(address, options)).metadata
}

/**
 * Same guarded fetch, but hands back the destination's payRequest exactly as it
 * was served. ALIAS mode proxies the document verbatim, and
 * {@link ProxyLnurlMetadata} would strip everything it does not model — most
 * importantly LUD-21's `verify` URL.
 */
export async function fetchDestinationPayRequest(
  address: string,
  options: { blockedHosts?: string[] } = {}
): Promise<unknown> {
  return (await fetchPayRequest(address, options)).raw
}

async function fetchPayRequest(
  address: string,
  options: { blockedHosts?: string[] }
): Promise<{ metadata: ProxyLnurlMetadata; raw: unknown }> {
  const parsed = parseLightningAddress(address)
  if (!parsed) throw new Error('Destination Lightning Address is invalid')
  // A destination on this instance is served by us, so it is fetched from the
  // origin this process actually answers on rather than the address' public
  // host — which may be unroutable from here, and is deliberately refused by
  // `safeHttpsGet` (HTTPS-only, no loopback). Loop safety is handled by the hop
  // counter and cycle detection, not by refusing to resolve.
  const local = await resolveLocalDestination(address)
  if (local) {
    return fetchMetadataUrl(
      new URL(
        `${local.origin}/api/lud16/${encodeURIComponent(local.username)}`
      ),
      [],
      true
    )
  }
  return fetchMetadataUrl(
    new URL(
      `https://${parsed.host}/.well-known/lnurlp/${encodeURIComponent(parsed.user)}`
    ),
    options.blockedHosts ?? []
  )
}

async function fetchMetadataUrl(
  initialUrl: URL,
  blockedHosts: string[],
  local = false
): Promise<{ metadata: ProxyLnurlMetadata; raw: unknown }> {
  let url = initialUrl
  for (let redirect = 0; redirect <= MAX_REDIRECTS; redirect++) {
    const response = await safeGet(url, blockedHosts, local)
    if (response.status >= 300 && response.status < 400) {
      const location = firstHeader(response.headers.location)
      if (!location || redirect === MAX_REDIRECTS) {
        throw new Error('Destination LNURL redirected too many times')
      }
      url = new URL(location, url)
      continue
    }
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`Destination LNURL returned HTTP ${response.status}`)
    }
    const raw = parseJson(response.body, 'Destination returned invalid JSON')
    const parsed = payMetadataSchema.safeParse(raw)
    if (!parsed.success || parsed.data.status === 'ERROR') {
      throw new Error(
        parsed.success
          ? parsed.data.reason || 'Destination rejected LNURL request'
          : 'Destination returned invalid LNURL metadata'
      )
    }
    if (parsed.data.maxSendable < parsed.data.minSendable) {
      throw new Error('Destination LNURL amount range is invalid')
    }
    if (!local) {
      await resolveSafeAddress(new URL(parsed.data.callback), blockedHosts)
    }
    return { metadata: parsed.data, raw }
  }
  throw new Error('Destination LNURL could not be resolved')
}

/**
 * The destination callback answered with LNURL `status: "ERROR"`: a definitive
 * refusal of this request, as opposed to a transport or protocol failure.
 */
export class DestinationRejectedError extends Error {}

export async function requestDestinationInvoice(input: {
  metadata: ProxyLnurlMetadata
  amountMsats: number
  comment?: string | null
  blockedHosts?: string[]
}): Promise<{
  bolt11: string
  paymentHash: string
  amountMsats: number
  expiresAt: Date
}> {
  const callback = new URL(input.metadata.callback)
  callback.searchParams.set('amount', String(input.amountMsats))
  if (input.comment && (input.metadata.commentAllowed ?? 0) > 0) {
    callback.searchParams.set(
      'comment',
      input.comment.slice(0, input.metadata.commentAllowed)
    )
  }

  // Derived rather than passed in, so every existing call site keeps working:
  // only a local metadata fetch can yield a callback on our own origin, because
  // `resolveSafeAddress` rejects a *remote* callback that points back at us.
  const local = callback.origin === (await resolveSelfOrigin())
  const response = await safeGet(callback, input.blockedHosts ?? [], local)
  if (response.status >= 300 && response.status < 400) {
    throw new Error('Destination callback must not redirect')
  }
  if (response.status < 200 || response.status >= 300) {
    // LNURL servers often send their `status: "ERROR"` refusal as a 4xx.
    const refusal = response.status < 500 ? lnurlRefusal(response.body) : null
    if (refusal) throw new DestinationRejectedError(refusal)
    throw new Error(`Destination callback returned HTTP ${response.status}`)
  }
  const json = parseJson(
    response.body,
    'Destination callback returned invalid JSON'
  ) as {
    status?: string
    reason?: string
    pr?: unknown
  }
  if (json.status === 'ERROR') {
    throw new DestinationRejectedError(
      json.reason || 'Destination callback rejected payment'
    )
  }
  if (typeof json.pr !== 'string' || !json.pr) {
    throw new Error('Destination callback did not return a BOLT11 invoice')
  }
  const invoice = parseExactPaymentInvoice(json.pr)
  if (
    !isDestinationInvoiceAmountAcceptable(
      input.amountMsats,
      invoice.amountMsats
    )
  ) {
    throw new Error(
      `Destination invoice is for ${invoice.amountMsats} msats, but ${input.amountMsats} msats were requested`
    )
  }
  const paymentHash = extractPaymentHash(json.pr)
  if (!paymentHash || paymentHash !== invoice.paymentHash) {
    throw new Error('Destination invoice payment hash is invalid')
  }
  if (invoice.expiresAt <= Date.now()) {
    throw new Error('Destination returned an expired invoice')
  }
  return {
    bolt11: json.pr,
    paymentHash,
    amountMsats: invoice.amountMsats,
    expiresAt: new Date(invoice.expiresAt)
  }
}

export interface SafeAddress {
  address: string
  family: 4 | 6
}

interface SafeResponse {
  status: number
  headers: IncomingHttpHeaders
  body: Uint8Array
}

/**
 * Resolve once, reject every private answer, then pin the HTTPS socket to the
 * checked addresses. This closes the classic resolve-check-fetch DNS rebinding
 * gap while preserving TLS hostname validation and SNI for the original host.
 */
export async function resolveSafeAddress(
  url: URL,
  blockedHosts: string[]
): Promise<SafeAddress[]> {
  if (url.protocol !== 'https:' || !url.hostname) {
    throw new Error('Destination LNURL must use HTTPS')
  }
  if (url.username || url.password) {
    throw new Error('Destination LNURL must not contain credentials')
  }
  const hostname = normalizeHostname(url.hostname)
  if (blockedHosts.map(normalizeHostname).filter(Boolean).includes(hostname)) {
    throw new Error('Destination LNURL points back to this LaWallet instance')
  }
  const family = isIP(hostname)
  const addresses: SafeAddress[] = family
    ? [{ address: hostname, family: family as 4 | 6 }]
    : (
        await withTimeout(
          lookup(hostname, { all: true, verbatim: true }),
          FETCH_TIMEOUT_MS,
          'Destination DNS lookup timed out'
        )
      ).map(item => ({
        address: item.address,
        family: item.family as 4 | 6
      }))
  if (
    addresses.length === 0 ||
    addresses.some(item => isPrivateNetworkAddress(item.address))
  ) {
    throw new Error('Destination LNURL resolves to a private network')
  }
  return addresses
}

/**
 * Remote destinations keep the full SSRF treatment. A destination on this
 * instance is fetched over loopback instead: the URL is built from
 * `resolveSelfOrigin()` (never from user input), and the guarded path would reject
 * it outright for being plain HTTP and/or private — which is exactly what it is
 * supposed to do for anything that is not us.
 */
async function safeGet(
  url: URL,
  blockedHosts: string[],
  local: boolean
): Promise<SafeResponse> {
  if (!local) return safeHttpsGet(url, blockedHosts)

  const expected = await resolveSelfOrigin()
  if (url.origin !== expected) {
    throw new Error('Local destination LNURL left this instance')
  }
  const response = await fetch(url, {
    headers: {
      accept: 'application/json',
      'user-agent': 'LaWallet-LUD16-Proxy/1',
      ...selfCallHeaders(url)
    },
    redirect: 'error',
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
  })
  const buffer = new Uint8Array(await response.arrayBuffer())
  if (buffer.byteLength > MAX_RESPONSE_BYTES) {
    throw new Error('Destination LNURL response is too large')
  }
  return {
    status: response.status,
    headers: Object.fromEntries(
      response.headers.entries()
    ) as IncomingHttpHeaders,
    body: buffer
  }
}

async function safeHttpsGet(
  url: URL,
  blockedHosts: string[]
): Promise<SafeResponse> {
  const pinned = await resolveSafeAddress(url, blockedHosts)
  return pinnedRequest(url, pinned, {
    method: 'GET',
    headers: {
      accept: 'application/json',
      'user-agent': 'LaWallet-LUD16-Proxy/1',
      ...remoteHopHeaders()
    },
    timeoutMs: FETCH_TIMEOUT_MS,
    maxBytes: MAX_RESPONSE_BYTES,
    label: 'Destination LNURL'
  })
}

/**
 * The outbound client for a host that came from user input. The socket is
 * pinned to `pinned`, the addresses the caller resolved and checked, so the
 * hostname is never resolved a second time and no socket is reused; redirects
 * are not followed; the response is cut off at `maxBytes`. TLS still validates
 * the original host.
 *
 * Node tries the first four addresses in turn until one connects. Nothing is
 * sent before that, so a POST reaches one of them at most.
 */
export function pinnedRequest(
  url: URL,
  pinned: SafeAddress[],
  options: {
    method: 'GET' | 'POST'
    headers: OutgoingHttpHeaders
    body?: string
    timeoutMs: number
    maxBytes: number
    /** Names the peer in "<label> response is too large". */
    label: string
  }
): Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }> {
  const send = url.protocol === 'http:' ? httpRequest : httpsRequest
  return new Promise((resolve, reject) => {
    const request = send(
      url,
      {
        method: options.method,
        // The body is taken as it arrives, so it must not be compressed.
        headers: { 'accept-encoding': 'identity', ...options.headers },
        signal: AbortSignal.timeout(options.timeoutMs),
        lookup: createPinnedLookup(pinned),
        // An option of `net.connect` that the request types leave out.
        ...{ autoSelectFamilyAttemptTimeout: CONNECT_ATTEMPT_TIMEOUT_MS },
        // The shared agent keeps sockets by hostname: a request pinned to a
        // new address could ride a socket opened to an old one.
        agent: false
      },
      response => {
        const tooLarge = new Error(`${options.label} response is too large`)
        // A peer that declares a large body and then stalls would otherwise
        // hold the request until it times out.
        if (Number(response.headers['content-length']) > options.maxBytes) {
          response.destroy()
          reject(tooLarge)
          return
        }
        const chunks: Buffer[] = []
        let size = 0
        response.on('data', (chunk: Buffer | Uint8Array | string) => {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          size += bytes.length
          if (size > options.maxBytes) {
            response.destroy(tooLarge)
            return
          }
          chunks.push(bytes)
        })
        response.once('end', () => {
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks)
          })
        })
        response.once('error', reject)
      }
    )
    // When every address fails, Node's AggregateError has an empty message.
    request.once('error', (error: NodeJS.ErrnoException) =>
      reject(
        error.message
          ? error
          : new Error(
              `${options.label} could not be connected to (${error.code})`,
              { cause: error }
            )
      )
    )
    // A `101` ends the request with neither a response nor an error, and stops
    // the timeout with it. After a normal answer this changes nothing.
    request.once('close', () =>
      reject(new Error(`${options.label} closed without a response`))
    )
    request.end(options.body)
  })
}

/**
 * Whether the peer compressed a body it was asked not to. {@link pinnedRequest}
 * hands the bytes over as they came, so they would be read as something else.
 */
export function isEncoded(headers: IncomingHttpHeaders): boolean {
  return (headers['content-encoding'] ?? '')
    .toLowerCase()
    .split(',')
    .some(coding => CONTENT_CODINGS.includes(coding.trim()))
}

/**
 * Pin the request to the addresses that passed the SSRF checks. Node asks
 * custom lookup functions for every address (`all: true`) when auto-family
 * selection is enabled, its default; that callback must receive an array.
 */
export function createPinnedLookup(pinned: SafeAddress[]): LookupFunction {
  return (_hostname, options, callback) => {
    if (options.all) {
      callback(null, pinned.slice(0, MAX_CONNECT_ADDRESSES))
      return
    }
    callback(null, pinned[0].address, pinned[0].family)
  }
}

function parseJson(bytes: Uint8Array, message: string): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    throw new Error(message)
  }
}

/** The reason of a LUD-06 `status: "ERROR"` body, or null when it is not one. */
function lnurlRefusal(bytes: Uint8Array): string | null {
  try {
    const json = parseJson(bytes, '') as {
      status?: string
      reason?: string
    } | null
    return json?.status === 'ERROR'
      ? json.reason || 'Destination callback rejected payment'
      : null
  } catch {
    return null
  }
}

function firstHeader(value: string | string[] | undefined): string | null {
  return Array.isArray(value) ? (value[0] ?? null) : (value ?? null)
}

function normalizeHostname(raw: string): string {
  const trimmed = raw.trim().toLowerCase().replace(/\.$/, '')
  if (!trimmed) return ''
  try {
    return new URL(
      trimmed.includes('://') ? trimmed : `https://${trimmed}`
    ).hostname
      .toLowerCase()
      .replace(/^\[|\]$/g, '')
      .replace(/\.$/, '')
  } catch {
    return trimmed.replace(/^\[|\]$/g, '').split(':')[0]
  }
}

export function isPrivateNetworkAddress(raw: string): boolean {
  const ip = raw.toLowerCase()
  if (isIP(ip) === 4) return blockedNetworks.check(ip, 'ipv4')
  // Not an address at all, or one that only means something on this host
  // (`fe80::1%en0`): never something to connect to.
  if (isIP(ip) !== 6 || ip.includes('%')) return true
  return (
    !publicIpv6.check(ip, 'ipv6') ||
    blockedNetworks.check(ip, 'ipv6') ||
    embeddedIpv4(ip).some(v4 => blockedNetworks.check(v4, 'ipv4'))
  )
}

/**
 * The IPv4 addresses a public IPv6 address stands for. A translator or tunnel
 * delivers the packet to that IPv4 address, so it has to pass the IPv4 rules.
 */
function embeddedIpv4(ip: string): string[] {
  // The URL parser writes every form, dotted quads included, as hextets.
  const [head, tail] = new URL(`http://[${ip}]`).hostname
    .slice(1, -1)
    .split('::')
  const left = head.split(':')
  const right = tail ? tail.split(':') : []
  const zeros = tail === undefined ? 0 : 8 - left.length - right.length
  const g = [...left, ...Array(zeros).fill('0'), ...right].map(part =>
    parseInt(part, 16)
  )
  const v4 = (hi: number, lo: number) =>
    [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff].join('.')

  const found: string[] = []
  // NAT64, 64:ff9b::/96: the last 32 bits.
  if (g[0] === 0x64) found.push(v4(g[6], g[7]))
  // 6to4, 2002::/16: right after the prefix.
  if (g[0] === 0x2002) found.push(v4(g[1], g[2]))
  // Teredo, 2001::/32: the server, then the client with its bits flipped.
  if (g[0] === 0x2001 && g[1] === 0) {
    found.push(v4(g[2], g[3]), v4(g[6] ^ 0xffff, g[7] ^ 0xffff))
  }
  // ISATAP, an interface id of [02]00:5efe:a.b.c.d under any prefix.
  if ((g[4] === 0 || g[4] === 0x200) && g[5] === 0x5efe) {
    found.push(v4(g[6], g[7]))
  }
  return found
}
