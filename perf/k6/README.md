# k6 load tests

Load scripts for the hot paths. Each script takes `BASE_URL` and refuses
production hosts (`*.lawallet.io`, `*.lawallet.ar`, `*.lacrypta.ar`,
`*.masize.com`, and the Vercel production aliases).

| script          | endpoints                                                           |
| --------------- | ------------------------------------------------------------------- |
| `lud16.js`      | `/.well-known/lnurlp/<user>` + `/api/lud16/<user>/cb`               |
| `nip05.js`      | `/.well-known/nostr.json?name=` (80% hits, 20% misses)              |
| `card-tap.js`   | `/api/cards/<id>/scan` + `/api/cards/<id>/scan/cb` (real SUN check) |
| `admin-read.js` | `/api/users/me`, `/api/users`, `/api/cards` (admin JWT)             |

## What the scripts never do

- **No invoices, no wallet minting, no payments.** The LUD-16 callback sends
  `amount=0`, which runs the full address and wallet lookup and is then rejected
  with a 400, just before the wallet driver would be called. `LIVE_CALLBACK=1`
  sends a real 1-sat amount: only use it against a wallet you own.
- The card callback gets a valid SUN from `POST /api/cards/<id>/emulate-tap`
  (admin) in `setup()`, then omits `pr`, so verification runs and the pay
  action rejects the request before the counter is claimed or a wallet is
  touched. The same p/c stays valid for the whole run.
- Default users and cards come from the local seed (`apps/web/mocks`) and avoid
  external calls: `lud16` skips `alice` (her real pubkey warms a Nostr profile
  from public relays) and the IDLE addresses (the LNCurl revive path on `/cb`).
  `card-tap` uses charlie's card, the only one with no NWC wallet. For a wallet
  stored as RECEIVE-only, `/scan` probes its relay on every tap.

## Run locally

```bash
pnpm start:dev-server   # prints this worktree's port, e.g. http://localhost:3825
```

```bash
docker run --rm -v "$PWD/perf/k6:/scripts:ro" -v "$PWD/perf/k6/out:/out" \
  -e BASE_URL=http://host.docker.internal:3825 -e PROFILE=load -e SUMMARY_DIR=/out \
  grafana/k6:1.4.2 run /scripts/lud16.js
```

`PROFILE` is `smoke` (1 VU, 30s), `load` (ramp to 20 VUs, hold 1m) or `spike`
(5 → 50 VUs). Thresholds default to p95 < 500ms, p99 < 1500ms and < 1% failed
requests per endpoint; override with `P95_MS` / `P99_MS`. Each run writes
`<script>-<profile>.md` (one baseline table row per endpoint) and the full
`.json` summary to `SUMMARY_DIR`.

Other knobs: `USERS=bob,diana` (lud16/nip05), `CARD_IDS=card-…` (card-tap),
`ADMIN_JWT` (card-tap/admin-read). Without `ADMIN_JWT` the scripts mint one via
`POST /api/dev/login`, which only exists under `next dev` with
`ENABLE_DEV_ROUTES=true`.

`next dev` compiles on demand and logs every Prisma query at `LOG_LEVEL=debug`,
so its numbers are pessimistic. For numbers closer to a deployment, build and
start the app with info-level logging, passing a JWT minted from the dev
server:

```bash
pnpm --filter @lawallet-nwc/web build
```

```bash
cd apps/web && LOG_LEVEL=info npx next start -p 3826
```

Rate limiting is per client IP (card routes allow 200/min). Worktree dev envs
set `RATE_LIMIT_ENABLED=false`; elsewhere a single k6 runner trips the
limiter, and that shows up as failed requests.

## Run against a preview

Actions → **k6 load test** → Run workflow, with the preview URL, a scenario
and a profile. The workflow refuses production hosts before k6 starts, sends
`x-vercel-protection-bypass` from the `VERCEL_AUTOMATION_BYPASS_SECRET` secret
when it is set, and passes `K6_ADMIN_JWT` (a JWT valid on that preview) as
`ADMIN_JWT` for the authenticated scripts. Results land in the job summary and
the `k6-results` artifact.

Previews share their database with whatever the preview is configured to use.
Point it at a disposable database, not one holding real wallets.
