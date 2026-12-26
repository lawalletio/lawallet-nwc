// Shared k6 config: target URL, safety guard, load profiles, thresholds, auth.
import http from 'k6/http'
import { textSummary } from 'https://jslib.k6.io/k6-summary/0.1.0/index.js'

export const BASE_URL = (__ENV.BASE_URL || 'http://localhost:3000').replace(
  /\/+$/,
  ''
)

// Never load-test production: every host under these domains, plus the Vercel
// production aliases. Preview URLs (*-git-*.vercel.app, hashed) stay allowed.
// The k6 workflow runs the same check before starting.
const BLOCKED_HOSTS = [
  'lawallet.io',
  'lawallet.ar',
  'lacrypta.ar',
  'masize.com',
  'lawallet-nwc.vercel.app',
  'lawallet-nwc-web.vercel.app'
]

const host = BASE_URL.replace(/^https?:\/\//, '')
  .split(/[/:?#]/)[0]
  .toLowerCase()
if (BLOCKED_HOSTS.some(b => host === b || host.endsWith(`.${b}`))) {
  throw new Error(`Refusing to load-test production host ${host}`)
}

// Vercel Deployment Protection: send the automation bypass when provided.
export const BASE_HEADERS = __ENV.VERCEL_AUTOMATION_BYPASS_SECRET
  ? { 'x-vercel-protection-bypass': __ENV.VERCEL_AUTOMATION_BYPASS_SECRET }
  : {}

const PROFILES = {
  smoke: [{ duration: '30s', target: 1 }],
  load: [
    { duration: '30s', target: 20 },
    { duration: '1m', target: 20 },
    { duration: '15s', target: 0 }
  ],
  spike: [
    { duration: '15s', target: 5 },
    { duration: '10s', target: 50 },
    { duration: '30s', target: 50 },
    { duration: '10s', target: 5 },
    { duration: '10s', target: 0 }
  ]
}

export const PROFILE = __ENV.PROFILE || 'smoke'
if (!PROFILES[PROFILE]) throw new Error(`Unknown PROFILE ${PROFILE}`)

const P95 = Number(__ENV.P95_MS || 500)
const P99 = Number(__ENV.P99_MS || 1500)

/**
 * Builds k6 options for a script. `endpoints` are the `endpoint` tag values
 * the script uses; each gets its own latency/error thresholds so the summary
 * reports them separately.
 */
export function options(endpoints) {
  const thresholds = {
    http_req_failed: ['rate<0.01'],
    http_req_duration: [`p(95)<${P95}`, `p(99)<${P99}`]
  }
  for (const e of endpoints) {
    thresholds[`http_req_duration{endpoint:${e}}`] = [
      `p(95)<${P95}`,
      `p(99)<${P99}`
    ]
    thresholds[`http_req_failed{endpoint:${e}}`] = ['rate<0.01']
    // Zero-cost threshold so k6 reports per-endpoint request counts.
    thresholds[`http_reqs{endpoint:${e}}`] = ['count>=0']
  }
  return {
    scenarios: {
      [PROFILE]: {
        executor: 'ramping-vus',
        startVUs: PROFILE === 'smoke' ? 1 : 0,
        stages: PROFILES[PROFILE],
        gracefulRampDown: '10s'
      }
    },
    thresholds,
    summaryTrendStats: ['avg', 'med', 'p(95)', 'p(99)', 'max'],
    // setup() may hit a cold `next dev` route compile.
    setupTimeout: '120s'
  }
}

/** Params for one request: headers, `endpoint` tag, accepted statuses. */
export function params(endpoint, { headers = {}, expect = [200] } = {}) {
  return {
    headers: { ...BASE_HEADERS, ...headers },
    tags: { endpoint },
    responseCallback: http.expectedStatuses(...expect)
  }
}

/**
 * Admin bearer token: `ADMIN_JWT` if set (previews), otherwise minted via the
 * dev-only `POST /api/dev/login` (needs ENABLE_DEV_ROUTES=true + next dev).
 */
export function adminToken() {
  if (__ENV.ADMIN_JWT) return __ENV.ADMIN_JWT
  const res = http.post(`${BASE_URL}/api/dev/login`, null, {
    headers: BASE_HEADERS
  })
  if (res.status !== 200) {
    throw new Error(
      `No ADMIN_JWT and /api/dev/login returned ${res.status}; set ADMIN_JWT`
    )
  }
  return res.json('token')
}

export const list = (value, fallback) =>
  (value || fallback)
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)

/** Text summary on stdout plus a one-row-per-endpoint markdown baseline. */
export function summary(name) {
  return data => {
    const m = data.metrics
    const dur = (data.state.testRunDurationMs || 1) / 1000
    const rows = Object.keys(m)
      .map(k => /^http_req_duration\{endpoint:(.+)\}$/.exec(k))
      .filter(Boolean)
      .map(([key, e]) => {
        const d = m[key].values
        const count = m[`http_reqs{endpoint:${e}}`]?.values.count ?? 0
        const failed = m[`http_req_failed{endpoint:${e}}`]?.values.rate ?? 0
        const f = v => (v ?? 0).toFixed(1)
        return `| ${name}/${e} | ${PROFILE} | ${count} | ${(count / dur).toFixed(1)} | ${f(d.med)} | ${f(d['p(95)'])} | ${f(d['p(99)'])} | ${(failed * 100).toFixed(2)}% |`
      })
    const md = [
      '| endpoint | profile | reqs | rps | p50 ms | p95 ms | p99 ms | errors |',
      '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |',
      ...rows
    ].join('\n')
    const out = __ENV.SUMMARY_DIR || '.'
    return {
      stdout: `${textSummary(data, { indent: ' ', enableColors: true })}\n\n${md}\n`,
      [`${out}/${name}-${PROFILE}.md`]: `${md}\n`,
      [`${out}/${name}-${PROFILE}.json`]: JSON.stringify(data, null, 2)
    }
  }
}
