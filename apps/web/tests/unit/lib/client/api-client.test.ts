import { describe, it, expect, vi, beforeEach } from 'vitest'
import { http, HttpResponse } from 'msw'
import { server } from '@/tests/mocks/server'
import { ApiClientError, createApiClient } from '@/lib/client/api-client'
import { reportApiReachable } from '@/lib/client/api-reachability'

function setup(token: string | null = 'jwt-1') {
  const onUnauthorized = vi.fn()
  const client = createApiClient({ getToken: () => token, onUnauthorized })
  return { client, onUnauthorized }
}

beforeEach(() => {
  reportApiReachable(true)
})

describe('createApiClient', () => {
  it.each([
    ['post', 'POST'],
    ['put', 'PUT'],
    ['patch', 'PATCH']
  ] as const)(
    '%s sends the JSON body with the bearer token',
    async (verb, method) => {
      const seen: Record<string, unknown> = {}
      server.use(
        http.all('/api/things', async ({ request }) => {
          seen.method = request.method
          seen.auth = request.headers.get('authorization')
          seen.contentType = request.headers.get('content-type')
          seen.body = await request.json()
          return HttpResponse.json({ id: 't1' })
        })
      )
      const { client } = setup()

      await expect(client[verb]('/api/things', { name: 'a' })).resolves.toEqual(
        { id: 't1' }
      )

      expect(seen).toEqual({
        method,
        auth: 'Bearer jwt-1',
        contentType: 'application/json',
        body: { name: 'a' }
      })
    }
  )

  it.each([
    ['get', 'GET'],
    ['del', 'DELETE']
  ] as const)('%s sends no body', async (verb, method) => {
    const seen: Record<string, unknown> = {}
    server.use(
      http.all('/api/things/1', async ({ request }) => {
        seen.method = request.method
        seen.body = await request.text()
        seen.contentType = request.headers.get('content-type')
        return HttpResponse.json({ ok: true })
      })
    )
    const { client } = setup()

    await client[verb]('/api/things/1')

    expect(seen).toEqual({ method, body: '', contentType: null })
  })

  it('reads the token again on every request, so a refreshed session is used', async () => {
    const seen: (string | null)[] = []
    server.use(
      http.get('/api/me', ({ request }) => {
        seen.push(request.headers.get('authorization'))
        return HttpResponse.json({})
      })
    )
    let token = 'old'
    const client = createApiClient({ getToken: () => token })

    await client.get('/api/me')
    token = 'new'
    await client.get('/api/me')

    expect(seen).toEqual(['Bearer old', 'Bearer new'])
  })

  it('resolves undefined for an empty 204 answer', async () => {
    server.use(
      http.delete(
        '/api/things/1',
        () => new HttpResponse(null, { status: 204 })
      )
    )

    await expect(setup().client.del('/api/things/1')).resolves.toBeUndefined()
  })

  it('throws an ApiClientError carrying the status, message, code and details of the server error', async () => {
    server.use(
      http.post('/api/wallet/pay', () =>
        HttpResponse.json(
          {
            error: {
              message: 'Payment required',
              code: 'PAYMENT_REQUIRED',
              details: { sats: 21 }
            }
          },
          { status: 402 }
        )
      )
    )

    const err = await setup()
      .client.post('/api/wallet/pay', {})
      .catch(e => e)

    expect(err).toBeInstanceOf(ApiClientError)
    expect(err).toMatchObject({
      name: 'ApiClientError',
      status: 402,
      message: 'Payment required',
      code: 'PAYMENT_REQUIRED',
      details: { sats: 21 }
    })
  })

  it('keeps the status and a default message when the error body is not JSON', async () => {
    server.use(
      http.get('/api/things', () => new HttpResponse('nope', { status: 500 }))
    )

    const err = await setup()
      .client.get('/api/things')
      .catch(e => e)

    expect(err).toBeInstanceOf(ApiClientError)
    expect(err).toMatchObject({
      status: 500,
      message: 'Request failed (500)',
      code: undefined
    })
  })

  it('signs the user out on a 401 only when there is no token left', async () => {
    server.use(
      http.get('/api/things', () => HttpResponse.json({}, { status: 401 }))
    )

    const without = setup(null)
    await expect(without.client.get('/api/things')).rejects.toMatchObject({
      status: 401
    })
    expect(without.onUnauthorized).toHaveBeenCalledOnce()
  })

  it('keeps the session on a 401 while a token is still held (permission denied, not logged out)', async () => {
    server.use(
      http.get('/api/things', () => HttpResponse.json({}, { status: 401 }))
    )

    const held = setup('jwt-1')
    await expect(held.client.get('/api/things')).rejects.toMatchObject({
      status: 401
    })
    expect(held.onUnauthorized).not.toHaveBeenCalled()
  })

  it('never signs the user out for a 403 or a server error', async () => {
    const { client, onUnauthorized } = setup(null)
    for (const status of [403, 500]) {
      server.use(
        http.get('/api/things', () => HttpResponse.json({}, { status }))
      )
      await expect(client.get('/api/things')).rejects.toMatchObject({ status })
    }
    expect(onUnauthorized).not.toHaveBeenCalled()
  })

  it('does not sign the user out when the server cannot be reached', async () => {
    server.use(http.get('/api/things', () => HttpResponse.error()))
    const { client, onUnauthorized } = setup(null)

    await expect(client.get('/api/things')).rejects.toThrow()

    expect(onUnauthorized).not.toHaveBeenCalled()
  })
})
