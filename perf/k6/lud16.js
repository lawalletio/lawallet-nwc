// LUD-16: payRequest lookup + pay callback.
//
// The callback runs in DRY mode by default: `amount=0` passes the query schema,
// walks the full address/wallet resolution (same DB reads as a real payment),
// and is rejected with 400 right before the wallet driver would mint an
// invoice. LIVE_CALLBACK=1 sends a real 1-sat amount instead — that makes the
// target's wallets create invoices, so only use it against wallets you own.
import http from 'k6/http'
import { check, sleep } from 'k6'
import {
  BASE_URL,
  options as build,
  params,
  list,
  summary
} from './lib/config.js'

// Seeded CUSTOM_NWC addresses (apps/web/mocks). Keep IDLE ones out: an idle
// primary address can trigger the LNCurl courtesy-wallet revive on /cb.
const USERS = list(__ENV.USERS, 'bob,diana,eve')
const LIVE = __ENV.LIVE_CALLBACK === '1'

export const options = build(['lud16', 'lud16_cb'])

export default function () {
  const user = USERS[Math.floor(Math.random() * USERS.length)]
  const res = http.get(
    `${BASE_URL}/.well-known/lnurlp/${user}`,
    params('lud16')
  )
  const ok = check(res, {
    'lud16 200': r => r.status === 200,
    'lud16 payRequest': r => r.json('tag') === 'payRequest'
  })
  if (!ok) return sleep(1)

  // Hit our own /cb route even when the target advertises a public callback
  // host, so the test never leaves BASE_URL.
  const cb = `${BASE_URL}/api/lud16/${user}/cb?amount=${LIVE ? 1000 : 0}`
  const cbRes = http.get(
    cb,
    params('lud16_cb', { expect: LIVE ? [200] : [400] })
  )
  check(cbRes, {
    'lud16 cb expected status': r => r.status === (LIVE ? 200 : 400)
  })
  sleep(1)
}

export const handleSummary = summary('lud16')
