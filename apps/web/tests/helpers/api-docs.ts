import { vi } from 'vitest'
import { http, HttpResponse } from 'msw'
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  type EventTemplate
} from 'nostr-tools/pure'
import { server } from '@/tests/mocks/server'

/**
 * Harness for the interactive API docs (`app/api-docs/`): MSW plays every
 * server the page could talk to, so a test asserts on WHICH host a request
 * reached, and a NIP-07 extension stub signs with a real key so the
 * Authorization header can be read back.
 */
export interface SeenRequest {
  method: string
  /** Absolute URL, host included: the point is which server was called. */
  url: string
  authorization: string | null
  /** Raw body text, '' when the request carried none. */
  body: string
}

// The docs page calls other origins, and happy-dom enforces CORS like a
// browser does.
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Allow-Methods': '*'
}

/**
 * Answers every request to every host with `reply` (404 when it returns
 * nothing) and returns the live list of the requests made. Preflights are
 * answered and left out of the list.
 */
export function captureRequests(
  reply: (
    request: SeenRequest
  ) =>
    Response | undefined | void | Promise<Response | undefined | void> = () =>
    undefined
): SeenRequest[] {
  const seen: SeenRequest[] = []
  server.use(
    http.all('*', async ({ request }) => {
      if (request.method === 'OPTIONS') {
        return new HttpResponse(null, { status: 204, headers: CORS })
      }
      const entry: SeenRequest = {
        method: request.method,
        url: request.url,
        authorization: request.headers.get('authorization'),
        body: await request.text()
      }
      seen.push(entry)
      const answer =
        (await reply(entry)) ??
        HttpResponse.json({ error: 'no test handler' }, { status: 404 })
      for (const [name, value] of Object.entries(CORS)) {
        answer.headers.set(name, value)
      }
      return answer
    })
  )
  return seen
}

/**
 * Installs a NIP-07 extension (`window.nostr`) holding a fresh key. Pass
 * `overrides` to make it refuse. Undo with `vi.unstubAllGlobals()`.
 */
export function installExtension(
  overrides: Partial<{
    getPublicKey: () => Promise<string>
    signEvent: (event: EventTemplate) => Promise<unknown>
  }> = {}
) {
  const secretKey = generateSecretKey()
  const pubkey = getPublicKey(secretKey)
  const extension = {
    getPublicKey: vi.fn(overrides.getPublicKey ?? (async () => pubkey)),
    signEvent: vi.fn(
      overrides.signEvent ??
        (async (event: EventTemplate) => finalizeEvent(event, secretKey))
    )
  }
  vi.stubGlobal('nostr', extension)
  return { pubkey, ...extension }
}

/** What a `Nostr <base64 event>` Authorization header was signed for. */
export function readNip98(header: string | null | undefined) {
  if (!header?.startsWith('Nostr ')) {
    throw new Error(`Not a NIP-98 Authorization header: ${header}`)
  }
  const event = JSON.parse(atob(header.slice('Nostr '.length))) as {
    id: string
    pubkey: string
    tags: string[][]
  }
  const tag = (name: string) => event.tags.find(t => t[0] === name)?.[1]
  return {
    id: event.id,
    pubkey: event.pubkey,
    url: tag('u'),
    method: tag('method'),
    payload: tag('payload')
  }
}
