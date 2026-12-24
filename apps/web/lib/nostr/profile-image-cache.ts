import { createHash } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { promises as fs } from 'node:fs'
import { isIP } from 'node:net'
import path from 'node:path'

import { prisma } from '@/lib/prisma'
import { getConfig } from '@/lib/config'
import type { NostrProfile } from '@/lib/nostr/profile'
import {
  isEncoded,
  isPrivateNetworkAddress,
  pinnedRequest,
  type SafeAddress
} from '@/lib/proxy/lnurl'
import { withTimeout } from '@/lib/wallet/payment-outcome'

const MAX_IMAGE_BYTES = 5 * 1024 * 1024
// One budget for the whole fetch: every DNS lookup, hop and body.
const IMAGE_TIMEOUT_MS = 10_000
// Image hosts redirect to a CDN; a chain longer than this is not one.
const MAX_REDIRECTS = 3
// Across every request of this process: each load can hold MAX_IMAGE_BYTES.
const MAX_PARALLEL_IMAGES = 6
const ALLOWED_IMAGE_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/avif'
])

const EXT_BY_TYPE: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif'
}

export type ProfileImageKind = 'AVATAR' | 'COVER'

interface PrecacheImageInput {
  npub: string
  kind: ProfileImageKind
  remoteUrl: string
}

interface PrecacheOptions {
  cacheDir?: string
  db?: typeof prisma
}

let running = 0
const waiting: (() => void)[] = []
const underway = new Set<string>()

/**
 * Loads an image once one of the {@link MAX_PARALLEL_IMAGES} slots is free,
 * unless the same one is already waiting or loading.
 */
// ponytail: first come first served, and the queue has no limit of its own
// (it holds URLs only); share it out per caller if one ever holds up others.
async function loadInSlot(
  input: PrecacheImageInput,
  options: PrecacheOptions
): Promise<void> {
  const key = JSON.stringify([input.npub, input.kind, input.remoteUrl])
  if (underway.has(key)) return
  underway.add(key)
  if (running < MAX_PARALLEL_IMAGES) running++
  else await new Promise<void>(resolve => waiting.push(resolve))
  try {
    await precacheProfileImage(input, options)
  } finally {
    underway.delete(key)
    // Hand the slot over, or give it back when nobody waits.
    const next = waiting.shift()
    if (next) next()
    else running--
  }
}

export async function precacheProfileImages(
  profile: Pick<NostrProfile, 'npub' | 'picture' | 'banner'>,
  options: PrecacheOptions = {}
) {
  const tasks: Promise<void>[] = []
  if (profile.picture) {
    tasks.push(
      loadInSlot(
        { npub: profile.npub, kind: 'AVATAR', remoteUrl: profile.picture },
        options
      )
    )
  }
  if (profile.banner) {
    tasks.push(
      loadInSlot(
        { npub: profile.npub, kind: 'COVER', remoteUrl: profile.banner },
        options
      )
    )
  }

  await Promise.allSettled(tasks)
}

export async function precacheProfileImage(
  input: PrecacheImageInput,
  options: PrecacheOptions = {}
) {
  const db = options.db ?? prisma
  const now = new Date()

  try {
    const response = await fetchImage(input.remoteUrl)
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`Image fetch failed with ${response.status}`)
    }
    if (isEncoded(response.headers)) {
      throw new Error('Image was sent with a content-encoding')
    }

    const contentType = (response.headers['content-type'] ?? '')
      .split(';')[0]
      .trim()
      .toLowerCase()
    if (!ALLOWED_IMAGE_TYPES.has(contentType)) {
      throw new Error(
        `Unsupported image content type: ${contentType || 'unknown'}`
      )
    }
    const bytes = response.body

    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const ext = EXT_BY_TYPE[contentType] ?? 'img'
    const cachePath = path.join(
      resolveProfileCacheDir(options.cacheDir),
      input.npub,
      `${input.kind.toLowerCase()}-${sha256}.${ext}`
    )
    await fs.mkdir(path.dirname(cachePath), { recursive: true })
    await fs.writeFile(cachePath, bytes)

    await db.nostrProfileImageCache.upsert({
      where: { npub_kind: { npub: input.npub, kind: input.kind } },
      create: {
        npub: input.npub,
        kind: input.kind,
        remoteUrl: input.remoteUrl,
        cachePath,
        contentType,
        byteSize: bytes.byteLength,
        sha256,
        cachedAt: now,
        failedAt: null,
        lastError: null
      },
      update: {
        remoteUrl: input.remoteUrl,
        cachePath,
        contentType,
        byteSize: bytes.byteLength,
        sha256,
        cachedAt: now,
        failedAt: null,
        lastError: null
      }
    })
  } catch (err) {
    await db.nostrProfileImageCache.upsert({
      where: { npub_kind: { npub: input.npub, kind: input.kind } },
      create: {
        npub: input.npub,
        kind: input.kind,
        remoteUrl: input.remoteUrl,
        failedAt: now,
        lastError: errorMessage(err)
      },
      update: {
        remoteUrl: input.remoteUrl,
        cachePath: null,
        contentType: null,
        byteSize: null,
        sha256: null,
        cachedAt: null,
        failedAt: now,
        lastError: errorMessage(err)
      }
    })
  }
}

export function resolveProfileCacheDir(override?: string): string {
  if (override) return path.resolve(override)
  const configured = getConfig(false).nostrProfileCache?.dir
  if (configured) return path.resolve(configured)
  if (process.env.NODE_ENV === 'production') return '/app/data/nostr-profiles'
  return path.resolve(process.cwd(), '.cache/nostr-profiles')
}

/**
 * The URL comes from a user's Nostr profile. Each hop is resolved once, refused
 * if any answer is private, and requested on a socket pinned to the address
 * that passed; redirects are followed here, never by the client, so the next
 * hop gets the same treatment.
 */
async function fetchImage(remoteUrl: string) {
  const deadline = Date.now() + IMAGE_TIMEOUT_MS
  const remaining = () => Math.max(1, deadline - Date.now())

  let url = parseImageUrl(remoteUrl)
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const pinned = await resolveImageHost(url.hostname, remaining())
    const response = await pinnedRequest(url, pinned, {
      method: 'GET',
      headers: { accept: 'image/*', 'user-agent': 'LaWallet-Profile-Cache/1' },
      timeoutMs: remaining(),
      maxBytes: MAX_IMAGE_BYTES,
      label: 'Image'
    })
    const { location } = response.headers
    if (response.status < 300 || response.status >= 400 || !location) {
      return response
    }
    url = parseImageUrl(location, url)
  }
  throw new Error('Image redirected too many times')
}

function parseImageUrl(rawUrl: string, base?: URL): URL {
  let parsed: URL
  try {
    parsed = new URL(rawUrl, base)
  } catch {
    throw new Error('Invalid image URL')
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only http(s) image URLs can be cached')
  }
  if (parsed.username || parsed.password) {
    throw new Error('Image URLs must not contain credentials')
  }

  const hostname = parsed.hostname.toLowerCase()
  if (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local')
  ) {
    throw new Error('Local image hostnames are not cacheable')
  }
  return parsed
}

async function resolveImageHost(
  rawHostname: string,
  timeoutMs: number
): Promise<SafeAddress[]> {
  const hostname = rawHostname.toLowerCase().replace(/^\[|\]$/g, '')
  const family = isIP(hostname)
  const addresses: SafeAddress[] = family
    ? [{ address: hostname, family: family as 4 | 6 }]
    : (
        await withTimeout(
          lookup(hostname, { all: true, verbatim: true }),
          timeoutMs,
          'Image DNS lookup timed out'
        )
      ).map(item => ({
        address: item.address,
        family: item.family as 4 | 6
      }))
  if (
    addresses.length === 0 ||
    addresses.some(item => isPrivateNetworkAddress(item.address))
  ) {
    throw new Error('Private image hosts are not cacheable')
  }
  return addresses
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
