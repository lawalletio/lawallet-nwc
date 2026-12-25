import { vi, type Mock } from 'vitest'
import { http, HttpResponse, type JsonBodyType } from 'msw'
import { server } from '@/tests/mocks/server'
import { createApiClient, type ApiClient } from '@/lib/client/api-client'

/**
 * Harness for the browser data hooks in `lib/client/hooks/`: the hooks run
 * against the real api-client and MSW plays the server, so a test asserts on
 * the request the server received and on what the hook returns.
 *
 *   vi.mock('@/components/admin/auth-context', async () =>
 *     (await import('@/tests/helpers/client-hooks')).authContextMock()
 *   )
 *
 * Call `resetHarness()` and `clearApiCache()` in `beforeEach`.
 */
export const JWT = 'test.jwt.token'

/** What `useAuth()` returns to the hook under test; mutate it per test. */
export const auth: {
  status: 'loading' | 'unauthenticated' | 'authenticated'
  pubkey: string | null
  role: string | null
  jwt: string | null
  refreshSession: Mock<() => Promise<boolean>>
  apiClient: ApiClient
} = {
  status: 'authenticated',
  pubkey: 'user-pubkey',
  role: 'USER',
  jwt: JWT,
  refreshSession: vi.fn(async () => true),
  apiClient: createApiClient({ getToken: () => auth.jwt })
}

export function authContextMock() {
  return { useAuth: () => auth }
}

/**
 * Signs the default user back in and answers 501 to any `/api/` call a test
 * did not declare, so a forgotten handler fails the test instead of reaching
 * whatever is listening on localhost.
 */
export function resetHarness() {
  server.use(
    http.all('*/api/*', ({ request }) =>
      HttpResponse.json(
        {
          error: {
            message: `No test handler for ${request.method} ${request.url}`
          }
        },
        { status: 501 }
      )
    )
  )
  auth.status = 'authenticated'
  auth.pubkey = 'user-pubkey'
  auth.role = 'USER'
  auth.jwt = JWT
  auth.refreshSession.mockReset()
  auth.refreshSession.mockResolvedValue(true)
}

export interface SeenRequest {
  method: string
  /** Pathname plus query string, as the server saw it. */
  path: string
  /** Parsed JSON body, or null when the request carried none. */
  body: unknown
  authorization: string | null
}

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete'

/**
 * Answers `method path` (query string ignored for matching) and returns the
 * live list of requests received. `reply` is the JSON body, or a function for
 * an answer that changes between calls.
 */
export function respond(
  method: Method,
  path: string,
  reply: JsonBodyType | ((seen: SeenRequest[]) => JsonBodyType),
  status = 200
): SeenRequest[] {
  const seen: SeenRequest[] = []
  server.use(
    http[method](`*${path}`, async ({ request }) => {
      const url = new URL(request.url)
      const text = await request.text()
      seen.push({
        method: request.method,
        path: url.pathname + url.search,
        body: text ? JSON.parse(text) : null,
        authorization: request.headers.get('authorization')
      })
      const body = typeof reply === 'function' ? reply(seen) : reply
      return HttpResponse.json(body, { status })
    })
  )
  return seen
}

/** Answers with the API's error envelope: `{ error: { message, code } }`. */
export function respondError(
  method: Method,
  path: string,
  status: number,
  message?: string,
  code?: string
): SeenRequest[] {
  return respond(
    method,
    path,
    message ? { error: { message, code: code ?? 'ERROR' } } : null,
    status
  )
}

/**
 * Lets a request that should NOT have been made reach the server, so
 * "nothing was refetched" is asserted after the fact and not before it.
 */
export function settle(ms = 30) {
  return new Promise<void>(resolve => setTimeout(resolve, ms))
}

/** The connection drops before any HTTP answer. */
export function respondNetworkFailure(method: Method, path: string) {
  server.use(http[method](`*${path}`, () => HttpResponse.error()))
}
