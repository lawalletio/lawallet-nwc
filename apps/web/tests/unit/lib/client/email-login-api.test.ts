import { describe, it, expect } from 'vitest'
import { http, HttpResponse } from 'msw'
import { server } from '@/tests/mocks/server'
import {
  EmailLoginError,
  previewMagicLink,
  requestMagicLink,
  verifyEmailLink,
  verifyMagicLink
} from '@/lib/client/email-login-api'

/** Answers `path` with `response` and records what the helper sent. */
function capture(path: string, response: () => Response) {
  const seen: { body?: unknown; contentType?: string | null } = {}
  server.use(
    http.post(path, async ({ request }) => {
      seen.contentType = request.headers.get('content-type')
      seen.body = await request.json()
      return response()
    })
  )
  return seen
}

describe('email login API helpers', () => {
  it('requests a magic link with the email, locale, context and username to claim', async () => {
    const seen = capture('/api/auth/email/request', () =>
      HttpResponse.json({ ok: true })
    )

    await expect(
      requestMagicLink('ana@example.com', 'es', 'wallet', 'ana')
    ).resolves.toEqual({ ok: true })

    expect(seen.contentType).toBe('application/json')
    expect(seen.body).toEqual({
      email: 'ana@example.com',
      locale: 'es',
      context: 'wallet',
      claimUsername: 'ana'
    })
  })

  it('sends only the email when nothing else is given', async () => {
    const seen = capture('/api/auth/email/request', () =>
      HttpResponse.json({ ok: true })
    )

    await requestMagicLink('ana@example.com')

    expect(seen.body).toEqual({ email: 'ana@example.com' })
  })

  it.each([
    ['previewMagicLink', previewMagicLink, '/api/auth/email/preview'],
    ['verifyMagicLink', verifyMagicLink, '/api/auth/email/verify'],
    ['verifyEmailLink', verifyEmailLink, '/api/account/emails/verify']
  ] as const)(
    '%s posts the token to its endpoint and returns the server answer',
    async (_name, call, path) => {
      const answer = { email: 'ana@example.com', token: 'session-jwt' }
      const seen = capture(path, () => HttpResponse.json(answer))

      await expect(call('magic-token')).resolves.toEqual(answer)
      expect(seen.body).toEqual({ token: 'magic-token' })
    }
  )

  it('rejects with the server message and keeps the status', async () => {
    capture('/api/auth/email/verify', () =>
      HttpResponse.json(
        { error: { message: 'This link has expired' } },
        { status: 410 }
      )
    )

    const err = await verifyMagicLink('old-token').catch(e => e)

    expect(err).toBeInstanceOf(EmailLoginError)
    expect(err.message).toBe('This link has expired')
    expect(err.status).toBe(410)
  })

  it('keeps the status when the error body is not JSON', async () => {
    capture(
      '/api/auth/email/request',
      () => new HttpResponse('Bad gateway', { status: 502 })
    )

    const err = await requestMagicLink('ana@example.com').catch(e => e)

    expect(err).toBeInstanceOf(EmailLoginError)
    expect(err.message).toBe('Request failed (502)')
    expect(err.status).toBe(502)
  })

  it('does not dress a network failure up as a server refusal', async () => {
    capture('/api/auth/email/verify', () => HttpResponse.error())

    const err = await verifyMagicLink('magic-token').catch(e => e)

    expect(err).toBeInstanceOf(Error)
    expect(err).not.toBeInstanceOf(EmailLoginError)
    expect(err.status).toBeUndefined()
  })
})
