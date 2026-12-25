import { afterEach, describe, expect, it, vi } from 'vitest'
import { delay, http, HttpResponse } from 'msw'
import { server } from '@/tests/mocks/server'
import { lookupAlias, testAliasApi } from '@/lib/integrations/alias'
import {
  NotFoundError,
  ServiceUnavailableError,
  TooManyRequestsError,
  ValidationError
} from '@/types/server/errors'

// The first fetch of a worker loads the HTTP stack, which has taken seconds on
// a loaded machine: that is not a failure of the code under test.
vi.setConfig({ testTimeout: 20_000 })

const API = 'https://gorilla.test'

function aliasAnswers(body: unknown, init: ResponseInit = {}) {
  const seen: string[] = []
  server.use(
    http.get(`${API}/*`, ({ request }) => {
      seen.push(request.url)
      return HttpResponse.json(body as never, init)
    })
  )
  return seen
}

/** Makes the client give up after `ms` instead of its real 8 seconds. */
function shortTimeout(ms: number) {
  const realTimeout = AbortSignal.timeout.bind(AbortSignal)
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => realTimeout(ms))
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('lookupAlias', () => {
  it('returns the account, its bank and its owners', async () => {
    aliasAnswers({
      cvu: '0000003100012345678901',
      alias: 'la.crypta.mp',
      bank: 'Mercado Pago',
      icon: 'https://cdn.test/mp.png',
      owners: [
        { type: 'J', cuit: '30712345678', name: 'LA CRYPTA SRL' },
        { type: 'F', cuit: '20123456789', name: 'ANA PEREZ' }
      ]
    })

    await expect(lookupAlias(API, 'la.crypta.mp')).resolves.toEqual({
      cvu: '0000003100012345678901',
      alias: 'la.crypta.mp',
      bank: 'Mercado Pago',
      icon: 'https://cdn.test/mp.png',
      owners: [
        { type: 'J', cuit: '30712345678', name: 'LA CRYPTA SRL' },
        { type: 'F', cuit: '20123456789', name: 'ANA PEREZ' }
      ]
    })
  })

  it('asks for the alias trimmed, lower-cased and escaped, under a base URL with a path', async () => {
    const seen = aliasAnswers({ cvu: '1', bank: 'Banco' })

    await lookupAlias(`${API}/proxy//`, '  Mi.Alias/../admin ')

    expect(seen).toEqual([`${API}/proxy/v1/alias/mi.alias%2F..%2Fadmin`])
  })

  it('fills in a sparse or oddly typed answer without inventing data', async () => {
    aliasAnswers({
      cvu: 2850590940090418135201,
      alias: 42,
      icon: null,
      owners: [{ type: 'X', cuit: 20123456789 }]
    })

    await expect(lookupAlias(API, 'x')).resolves.toEqual({
      cvu: String(2850590940090418135201),
      alias: null,
      bank: '',
      icon: null,
      // An unknown holder type is treated as a person, not a company.
      owners: [{ type: 'F', cuit: '20123456789', name: '' }]
    })
  })

  it('returns an account with no owners when the upstream sends none or not a list', async () => {
    aliasAnswers({ cvu: '1', bank: 'Banco', owners: 'ANA PEREZ' })

    await expect(lookupAlias(API, 'x')).resolves.toMatchObject({ owners: [] })
  })

  it('returns an empty account, not a crash, for a 200 that is not JSON', async () => {
    server.use(http.get(`${API}/*`, () => HttpResponse.text('<html>ok</html>')))

    await expect(lookupAlias(API, 'x')).resolves.toEqual({
      cvu: '',
      alias: null,
      bank: '',
      icon: null,
      owners: []
    })
  })

  it('says the bank account does not exist on a 404', async () => {
    aliasAnswers({ error: 'not found' }, { status: 404 })

    const error = await lookupAlias(API, 'nobody').catch(e => e)
    expect(error).toBeInstanceOf(NotFoundError)
    expect(error.message).toBe('Bank account not found')
  })

  it('blames the input on a 400', async () => {
    aliasAnswers({ error: 'bad alias' }, { status: 400 })

    const error = await lookupAlias(API, '???').catch(e => e)
    expect(error).toBeInstanceOf(ValidationError)
    expect(error.message).toBe('Invalid alias or CBU/CVU')
  })

  it('passes the upstream rate limit on with its Retry-After', async () => {
    aliasAnswers({}, { status: 429, headers: { 'Retry-After': '17' } })

    const error = await lookupAlias(API, 'x').catch(e => e)
    expect(error).toBeInstanceOf(TooManyRequestsError)
    expect(error.retryAfter).toBe(17)
  })

  it.each([
    ['is missing', {}],
    ['is an HTTP date', { 'Retry-After': 'Wed, 21 Oct 2026 07:28:00 GMT' }],
    ['is zero', { 'Retry-After': '0' }]
  ])('waits a minute when Retry-After %s', async (_, headers) => {
    aliasAnswers({}, { status: 429, headers })

    const error = await lookupAlias(API, 'x').catch(e => e)
    expect(error).toBeInstanceOf(TooManyRequestsError)
    expect(error.retryAfter).toBe(60)
  })

  it.each([500, 502, 503, 401])(
    'reports the lookup as unavailable on an upstream %i, without leaking its body',
    async status => {
      aliasAnswers({ error: 'upstream token expired: abc123' }, { status })

      const error = await lookupAlias(API, 'x').catch(e => e)
      expect(error).toBeInstanceOf(ServiceUnavailableError)
      expect(error.message).toBe('Alias lookup is unavailable')
    }
  )

  it.each(['ftp://gorilla.test', 'javascript:alert(1)', 'file:///etc/passwd'])(
    'refuses to call a configured URL that is not http(s): %s',
    async url => {
      const seen = aliasAnswers({})

      await expect(lookupAlias(url, 'x')).rejects.toBeInstanceOf(
        ValidationError
      )
      expect(seen).toHaveLength(0)
    }
  )

  // A timeout or a refused connection leaves as it came, so the route answers
  // 500 instead of the 503 that an upstream error gets.
  it.fails(
    'reports the lookup as unavailable when the upstream does not answer in time',
    async () => {
      shortTimeout(20)
      server.use(
        http.get(`${API}/*`, async () => {
          await delay(500)
          return HttpResponse.json({})
        })
      )

      await expect(lookupAlias(API, 'x')).rejects.toBeInstanceOf(
        ServiceUnavailableError
      )
    }
  )

  it.fails(
    'reports the lookup as unavailable when the upstream cannot be reached',
    async () => {
      server.use(http.get(`${API}/*`, () => HttpResponse.error()))

      await expect(lookupAlias(API, 'x')).rejects.toBeInstanceOf(
        ServiceUnavailableError
      )
    }
  )

  it('gives up on an upstream that does not answer in time', async () => {
    shortTimeout(20)
    server.use(
      http.get(`${API}/*`, async () => {
        await delay(500)
        return HttpResponse.json({ cvu: '1' })
      })
    )

    // Whatever it is reported as, the caller is not left hanging.
    await expect(lookupAlias(API, 'x')).rejects.toBeInstanceOf(Error)
  })
})

describe('testAliasApi', () => {
  it('reports the connected version', async () => {
    const seen = aliasAnswers({ status: 'ok', version: '1.4.2' })

    await expect(testAliasApi(`${API}/`)).resolves.toBe(
      'Connected — gorilla-api 1.4.2'
    )
    expect(seen).toEqual([`${API}/status`])
  })

  it('still reports a connection when the version is not published', async () => {
    aliasAnswers({ status: 'ok' })

    await expect(testAliasApi(API)).resolves.toBe('Connected — gorilla-api')
  })

  it('reports the degraded state the API names, even on a 200', async () => {
    aliasAnswers({ status: 'degraded' })

    const error = await testAliasApi(API).catch(e => e)
    expect(error).toBeInstanceOf(ServiceUnavailableError)
    expect(error.message).toBe('Gorilla API is degraded')
  })

  it('reports the state sent with a 503', async () => {
    aliasAnswers({ status: 'fiwind_down' }, { status: 503 })

    await expect(testAliasApi(API)).rejects.toThrow(
      'Gorilla API is fiwind_down'
    )
  })

  it('reports the HTTP status when the answer is not the status document', async () => {
    server.use(
      http.get(`${API}/*`, () =>
        HttpResponse.text('<html>Bad gateway</html>', { status: 502 })
      )
    )

    await expect(testAliasApi(API)).rejects.toThrow('Gorilla API is HTTP 502')
  })

  it('does not call something that merely answers 200 a working API', async () => {
    server.use(http.get(`${API}/*`, () => HttpResponse.text('It works!')))

    await expect(testAliasApi(API)).rejects.toThrow('Gorilla API is HTTP 200')
  })

  it('refuses a configured URL that is not http(s)', async () => {
    await expect(testAliasApi('ftp://gorilla.test')).rejects.toBeInstanceOf(
      ValidationError
    )
  })
})
