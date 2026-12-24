/**
 * A request to a user-supplied host leaves through `node:https` on a pinned
 * socket, not through `fetch`. These answer it from the `fetch` stub a test
 * already describes its responses with, so one stub covers both transports.
 */
export function requestFromFetchStub(
  url: URL,
  options: { headers: Record<string, string> },
  onResponse: (res: unknown) => void
) {
  let onError: (error: unknown) => void = () => {}
  const request = {
    once(event: string, handler: (error: unknown) => void) {
      if (event === 'error') onError = handler
      return request
    },
    end() {
      Promise.resolve()
        .then(() => fetch(String(url), { headers: options.headers }))
        .then(async (res: Partial<Response>) => {
          const body = res.json
            ? JSON.stringify(await res.json())
            : res.text
              ? await res.text()
              : ''
          const handlers: Record<string, (chunk?: Buffer) => void> = {}
          const listen = (event: string, handler: () => void) => {
            handlers[event] = handler
            return incoming
          }
          const incoming = {
            statusCode: res.status ?? (res.ok ? 200 : 500),
            headers: {
              location: res.headers?.get('location') ?? undefined,
              'content-encoding':
                res.headers?.get('content-encoding') ?? undefined
            },
            on: listen,
            once: listen
          }
          onResponse(incoming)
          handlers.data?.(Buffer.from(body))
          handlers.end?.()
        })
        .catch(onError)
    }
  }
  return request
}

/** Factory for `vi.mock('node:https', httpsFromFetchStub)`. */
export async function httpsFromFetchStub(
  importOriginal: () => Promise<unknown>
) {
  const actual = (await importOriginal()) as typeof import('node:https')
  return {
    ...actual,
    request: requestFromFetchStub,
    default: { ...actual, request: requestFromFetchStub }
  }
}
