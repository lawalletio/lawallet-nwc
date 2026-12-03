// NTAG424 card tap: LNURL-withdraw scan + withdraw callback.
//
// setup() asks the admin-only `POST /api/cards/:id/emulate-tap` for a valid
// SUN (p/c) per card. Each iteration then:
//   1. GET /api/cards/:id/scan?p&c     -> withdrawRequest (what the POS reads)
//   2. GET /api/cards/:id/scan/cb?p&c  -> real SUN verification, then 400
//      because no `pr` invoice is sent.
// The callback never claims the tap counter and never pays: verification is
// read-only and the pay action rejects the missing invoice before touching the
// wallet, so the same p/c stays valid for the whole run.
//
// Pick cards whose owner has no NWC wallet (default: seed cards of users with
// an IDLE address). For a NWC wallet stored as RECEIVE-only, /scan probes the
// wallet's relay for send capability on every tap — with the seed's fake
// connection strings that means hammering public relays.
//
// Card routes are rate limited per client IP (200/min). Run the target with
// RATE_LIMIT_ENABLED=false to measure the handlers rather than the limiter;
// 429s are counted in `rate_limited` either way.
import http from 'k6/http'
import { check, sleep } from 'k6'
import { Counter } from 'k6/metrics'
import {
  BASE_URL,
  options as build,
  params,
  adminToken,
  list,
  summary
} from './lib/config.js'

const CARD_IDS = list(__ENV.CARD_IDS, 'card-04A30FCB775E83')
const rateLimited = new Counter('rate_limited')

export const options = build(['card_scan', 'card_scan_cb'])

export function setup() {
  const token = adminToken()
  return CARD_IDS.map(id => {
    const res = http.post(`${BASE_URL}/api/cards/${id}/emulate-tap`, null, {
      headers: { ...params('setup').headers, Authorization: `Bearer ${token}` }
    })
    if (res.status !== 200) {
      throw new Error(`emulate-tap ${id} returned ${res.status}: ${res.body}`)
    }
    return { id, p: res.json('p'), c: res.json('c') }
  })
}

export default function (taps) {
  const { id, p, c } = taps[Math.floor(Math.random() * taps.length)]
  const qs = `p=${p}&c=${c}`

  const scan = http.get(
    `${BASE_URL}/api/cards/${id}/scan?${qs}`,
    params('card_scan')
  )
  if (scan.status === 429) rateLimited.add(1)
  check(scan, {
    'scan 200': r => r.status === 200,
    'scan withdrawRequest': r =>
      r.status === 200 && r.json('tag') === 'withdrawRequest'
  })

  const cb = http.get(
    `${BASE_URL}/api/cards/${id}/scan/cb?${qs}`,
    params('card_scan_cb', { expect: [400] })
  )
  if (cb.status === 429) rateLimited.add(1)
  check(cb, {
    // A 400 on the missing `pr` proves SUN verification passed; a bad SUN is
    // also a 400, but with a different message and no `pr` detail.
    'cb verified, stopped before pay': r =>
      r.status === 400 && r.json('error.details.0.path.0') === 'pr'
  })
  sleep(1)
}

export const handleSummary = summary('card-tap')
