import { describe, expect, it } from 'vitest'
import { redactPathBearerTokens, scrubEvent } from '@/lib/observability/pii'

const TOKEN = 'AbC_dEf-0123456789abcdefghijklmnopqrstuvwxy'

describe('withdraw link bearer redaction', () => {
  it.each([
    [`/w/${TOKEN}`, '/w/[token]'],
    [`/api/withdraw-links/claim/${TOKEN}`, '/api/withdraw-links/claim/[token]'],
    [`/api/withdraw-links/lnurl/${TOKEN}`, '/api/withdraw-links/lnurl/[token]'],
    ['/api/withdraw-links/lnurl/cb', '/api/withdraw-links/lnurl/cb'],
    ['/api/withdraw-links/abc/reclaim', '/api/withdraw-links/abc/reclaim']
  ])('%s → %s', (path, expected) => {
    expect(redactPathBearerTokens(path)).toBe(expected)
  })

  it('scrubs the token from Sentry URLs, transactions and the callback k1', () => {
    const event = scrubEvent({
      transaction: `/w/${TOKEN}`,
      request: {
        url: `https://w.example/api/withdraw-links/lnurl/cb?k1=${TOKEN}&pr=lnbc1`,
        query_string: `k1=${TOKEN}&pr=lnbc1`
      }
    })
    expect(JSON.stringify(event)).not.toContain(TOKEN)
    expect(event.request!.url).toContain('/api/withdraw-links/lnurl/cb')
  })
})
