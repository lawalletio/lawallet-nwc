# Testing guide

How to run the tests, how they are organized, how to write new ones, what to mock, and the coverage bar new code has to clear.

Most of this guide is about `apps/web/`, where almost all the tests are. The other workspaces are covered in [Other workspaces](#other-workspaces), browser tests in [TESTING-E2E.md](./TESTING-E2E.md).

The web suite is large: 392 test files and about 4,800 tests in December 2026. A full run took 40 seconds on an idle laptop and four minutes on a busy one. While you iterate, run one file (see below) and leave the full run for the end.

---

## Table of contents

- [Quick start](#quick-start)
- [Testing stack](#testing-stack)
- [Test layers](#test-layers)
- [Directory layout](#directory-layout)
- [Running tests](#running-tests)
- [Writing unit tests](#writing-unit-tests)
- [Writing API integration tests](#writing-api-integration-tests)
- [Postgres-tier tests](#postgres-tier-tests)
- [Mocking strategies](#mocking-strategies)
- [Helpers reference](#helpers-reference)
- [Coverage requirements](#coverage-requirements)
- [Best practices](#best-practices)
- [Common pitfalls](#common-pitfalls)
- [Other workspaces](#other-workspaces)
- [CI](#ci)

---

## Quick start

From the repo root:

```bash
pnpm test                                             # every workspace, through Turborepo
pnpm --filter @lawallet-nwc/web test                  # the whole web suite, once
pnpm --filter @lawallet-nwc/web test:watch            # rerun on file change
pnpm --filter @lawallet-nwc/web test:coverage         # whole suite + coverage report

# one file
pnpm --filter @lawallet-nwc/web exec vitest run tests/unit/lib/jwt.test.ts
```

> **Do not pass a file after `--`.** `pnpm --filter @lawallet-nwc/web test -- <file>` and `pnpm test -- <file>` run the **whole suite**: pnpm forwards the `--` to Vitest, which then ignores everything after it. Call `vitest run` directly, as above.

All scripts are defined in [apps/web/package.json](../apps/web/package.json). Tests live under [apps/web/tests/](../apps/web/tests/).

---

## Testing stack

| Tool                                                                     | Role                                                     |
| ------------------------------------------------------------------------ | -------------------------------------------------------- |
| [Vitest 5](https://vitest.dev)                                           | Test runner, assertion library, watch mode, UI, coverage |
| [happy-dom](https://github.com/capricorn86/happy-dom)                    | Lightweight DOM for hook/component tests                 |
| [MSW](https://mswjs.io)                                                  | HTTP mocking for outbound calls (Alby, third-party)      |
| [@faker-js/faker](https://fakerjs.dev)                                   | Random fixture data                                      |
| [@testing-library/jest-dom](https://github.com/testing-library/jest-dom) | DOM matchers (`toBeInTheDocument`, etc.)                 |
| [fake-indexeddb](https://github.com/dumbmatter/fakeIndexedDB)            | IndexedDB polyfill for client-side cache modules         |

Configuration lives in [apps/web/vitest.config.ts](../apps/web/vitest.config.ts). Key settings:

- `globals: true` — `describe`, `it`, `expect` are global (no per-file imports needed)
- Two projects. `node` runs every `.test.ts` file in plain Node, with `tests/setup.node.ts` (MSW only). `dom` runs every `.test.tsx` file, and the `.ts` tests listed in `domTests` (those under `tests/unit/lib/client/` and `tests/unit/components/`), in happy-dom with `tests/setup.ts`, which adds the jest-dom matchers and a fake IndexedDB. A `.ts` test outside that list has no DOM.
- `@/*` path alias resolves to `apps/web/`

---

## Test layers

| Layer         | Tool                                                                  | Scope                                                | Runs in `pnpm test`                |
| ------------- | --------------------------------------------------------------------- | ---------------------------------------------------- | ---------------------------------- |
| Unit          | Vitest                                                                | Hooks, utilities, lib functions                      | Yes                                |
| Component     | Vitest + Testing Library + happy-dom                                  | UI components and pages                              | Yes                                |
| API           | Vitest + Prisma mock + MSW                                            | Route handlers, middleware, auth                     | Yes                                |
| Postgres tier | Vitest + a real PostgreSQL (`tests/database/`)                        | Locks, constraints and races a mock cannot reproduce | Skipped unless a database is given |
| E2E           | Playwright (`apps/web/e2e/` — see [TESTING-E2E.md](./TESTING-E2E.md)) | Real server + database + auth                        | No (`pnpm e2e`)                    |
| Bench         | Vitest bench (`apps/web/bench/` — see [BENCHMARK.md](./BENCHMARK.md)) | CPU-bound hot paths                                  | No (`pnpm bench`)                  |

**Most coverage should come from fast unit and API tests.** Use the Postgres tier only for behaviour that depends on the database itself, and E2E for the few paths that need a real browser.

---

## Directory layout

```
apps/web/tests/
├── setup.node.ts            # Vitest setup for the node project — MSW
├── setup.ts                 # Vitest setup for the dom project — adds jest-dom, IndexedDB polyfill
├── helpers/                 # see "Helpers reference"
├── mocks/
│   ├── handlers.ts          # MSW handlers for outbound HTTP
│   └── server.ts            # MSW server instance
├── unit/
│   ├── lib/                 # lib modules; lib/client/ holds browser-side modules
│   ├── components/          # component tests
│   ├── app/                 # pages, instrumentation, manifest
│   └── backup/              # backup and restore
├── integration/
│   └── api/                 # route handler tests
└── database/                # *.postgres.test.ts — need a real PostgreSQL
```

**Naming:** mirror the path of the source file. `lib/jwt.ts` → `tests/unit/lib/jwt.test.ts`. `app/api/cards/route.ts` → `tests/integration/api/cards.test.ts`. Vitest only collects `tests/**/*.test.ts` and `tests/**/*.test.tsx`, so a test file placed next to its source is never run.

---

## Running tests

From `apps/web/`:

```bash
pnpm test                                             # full suite, single run
pnpm test:watch                                       # interactive watch mode
pnpm test:ui                                          # Vitest browser UI
pnpm test:coverage                                    # full suite + coverage/ report
npx vitest run tests/unit/lib/jwt.test.ts             # single file
npx vitest run tests/integration/api                  # whole folder
npx vitest run tests/unit/lib/jwt.test.ts -t 'creates a valid token string'   # one test
```

The same from the repo root, without changing directory:

```bash
pnpm --filter @lawallet-nwc/web exec vitest run tests/unit/lib/jwt.test.ts
pnpm --filter @lawallet-nwc/web exec vitest run tests/unit/lib/jwt.test.ts -t 'creates a valid token string'
```

`-t` filters by test name but still loads every file it is given. Without a path it loads the whole suite and skips what does not match, so pair it with a file or a folder.

Coverage output lands in `apps/web/coverage/` (HTML at `coverage/index.html`, lcov at `coverage/lcov.info`). The HTML report is the friendliest way to find untested branches.

---

## Writing unit tests

Unit tests live under `tests/unit/`. They cover one module, mock everything across the boundary, and aim to be fast and deterministic.

**Skeleton:**

```ts
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createJwtToken, verifyJwtToken } from '@/lib/jwt'

const SECRET = 'test-secret-that-is-long-enough'

describe('createJwtToken', () => {
  it('encodes the payload', () => {
    const token = createJwtToken({ userId: 'u1' }, SECRET, { expiresIn: '1h' })
    expect(verifyJwtToken(token, SECRET).payload.userId).toBe('u1')
  })

  it('rejects an invalid secret', () => {
    const token = createJwtToken({ userId: 'u1' }, SECRET, { expiresIn: '1h' })
    expect(() => verifyJwtToken(token, 'wrong')).toThrow('Invalid token')
  })
})
```

**Conventions:**

- One `describe` per public function or behavior cluster.
- Test names start with a verb: `'returns ...'`, `'throws ...'`, `'rejects ...'`.
- Reset shared state in `beforeEach` (`vi.clearAllMocks()`, `resetPrismaMock()`).
- Prefer many small `it()` cases over a few long ones with multiple assertions.
- Cover **golden path + error path + edge cases** for every public export.

See [apps/web/tests/unit/lib/jwt.test.ts](../apps/web/tests/unit/lib/jwt.test.ts) for a representative example.

---

## Writing API integration tests

API tests live under `tests/integration/api/`. They import the route handlers (`GET`, `POST`, etc.) directly and exercise them with a fabricated `NextRequest` — no live server, no live database.

**Skeleton (adapted from [cards.test.ts](../apps/web/tests/integration/api/cards.test.ts)):**

```ts
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createNextRequest, assertResponse } from '@/tests/helpers/api-helpers'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'
import { createCardFixture } from '@/tests/helpers/fixtures'
import { AuthorizationError } from '@/types/server/errors'

// 1. Mock cross-cutting concerns BEFORE importing the route
vi.mock('@/lib/config', () => ({
  getConfig: vi.fn(() => ({
    maintenance: { enabled: false },
    requestLimits: { maxBodySize: 1048576, maxJsonSize: 1048576 }
  }))
}))

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  withRequestLogging: (fn: any) => fn
}))

vi.mock('@/lib/middleware/maintenance', () => ({ checkMaintenance: vi.fn() }))
vi.mock('@/lib/middleware/request-limits', () => ({
  checkRequestLimits: vi.fn()
}))
vi.mock('@/lib/auth/unified-auth', () => ({
  authenticateWithPermission: vi.fn()
}))

// 2. Import AFTER mocks are in place
import { GET } from '@/app/api/cards/route'
import { authenticateWithPermission } from '@/lib/auth/unified-auth'

const ADMIN_PUBKEY = 'a'.repeat(64)

beforeEach(() => {
  resetPrismaMock()
  vi.clearAllMocks()
})

describe('GET /api/cards', () => {
  it('returns cards for an admin caller', async () => {
    vi.mocked(authenticateWithPermission).mockResolvedValue({
      pubkey: ADMIN_PUBKEY,
      role: 'ADMIN' as any,
      method: 'nip98'
    })
    const card = createCardFixture()
    vi.mocked(prismaMock.card.findMany).mockResolvedValue([card] as any)

    const res = await GET(createNextRequest('/api/cards'))
    const body: any = await assertResponse(res, 200)
    expect(body).toHaveLength(1)
  })

  it('rejects unauthorized callers with 403', async () => {
    vi.mocked(authenticateWithPermission).mockRejectedValue(
      new AuthorizationError('Not authorized')
    )
    const res = await GET(createNextRequest('/api/cards'))
    expect(res.status).toBe(403)
  })
})
```

**Order matters:** every `vi.mock()` must run _before_ the route module is imported, because Next.js route handlers wire up middleware at module load. Get this wrong and your mocks silently no-op.

Mock the function the route actually calls. Most routes use `authenticateWithPermission`; some use `authenticateWithRole` or `authenticate`. A mock factory that leaves out the one in use makes the handler fail with a 500.

For dynamic routes like `/api/cards/[id]`, wrap params with `createParamsPromise` from [route-helpers.ts](../apps/web/tests/helpers/route-helpers.ts):

```ts
const ctx = createParamsPromise({ id: 'card_123' })
const res = await GET(req, ctx)
```

---

## Postgres-tier tests

The files in `apps/web/tests/database/` (`*.postgres.test.ts`) run against a real PostgreSQL. They cover what a mocked client cannot: row locks, unique and partial indexes, triggers, and concurrent claims (cards, withdraw links, OAuth grants, account deletion, forwarding).

They are skipped in a normal run. Each file runs only when its environment variable holds a connection string whose database name ends in `_e2e` or `_test`:

- `CARD_PAYMENT_TEST_DATABASE_URL` — every file except one
- `NWC_VAULT_TEST_DATABASE_URL` — `nwc-vault-unification.e2e.postgres.test.ts`

The database must already have the migrations applied. The one `pnpm e2e` provisions (your dev database name plus `_e2e`) qualifies. These tests write to the database they are given; never point them at a database you care about.

```bash
# from apps/web — one file
CARD_PAYMENT_TEST_DATABASE_URL='postgresql://USER:PASSWORD@HOST:PORT/lawallet_e2e' \
  npx vitest run tests/database/withdraw-links.postgres.test.ts
```

To run the whole tier, give it a throwaway database whose name ends in `_test` or `_e2e` and run one file at a time: the files share the database, and two of them rewrite the same singleton row.

```bash
# from apps/web
export DATABASE_URL='postgresql://USER:PASSWORD@HOST:PORT/lawallet_test'
export CARD_PAYMENT_TEST_DATABASE_URL=$DATABASE_URL
export NWC_VAULT_TEST_DATABASE_URL=$DATABASE_URL
export NWC_VAULT_SECRET='ci-nwc-vault-secret-minimum-32-characters'
export JWT_SECRET='ci-build-secret-minimum-32-characters-long'

E2E_DATABASE_URL=$DATABASE_URL npx prisma migrate deploy
npx vitest run tests/database --no-file-parallelism
```

The first four variables are needed. The two `*_TEST_DATABASE_URL` variables switch the files on. `DATABASE_URL` is what the route handlers under test connect with: two files call real handlers, and without it they fail to connect. `NWC_VAULT_SECRET` is the key the vault test encrypts with; any value of 32 characters or more works. `JWT_SECRET` is the exception: the tier passes without it today, since no file in it mints a token. It is in the recipe because CI sets it and a route that signs a session token needs it. The app config accepts its absence and refuses a value shorter than 32 characters. Keep the `E2E_DATABASE_URL=` prefix on the migrate step: `prisma.config.ts` loads the checkout's env files over the environment, so a bare `prisma migrate deploy` migrates your dev database and leaves the throwaway one empty. `apps/web/tests/database/README.md` has the same recipe.

In CI this tier has its own job, `Test (Postgres)`: it starts a PostgreSQL service with a database named `lawallet_test`, applies the migrations, runs the folder as above, and fails if any test was skipped. The plain `Test` job does not set the variables, so the tier is skipped there.

---

## Mocking strategies

### Prisma — `tests/helpers/prisma-mock.ts`

Each model listed in the file is replaced with a mock that has independent `vi.fn()` stubs per method (`findUnique`, `findMany`, `create`, …). A new Prisma model has to be added to both lists in that file (`createPrismaMock` and `resetPrismaMock`) before a test can stub it. The mock is wired in automatically via:

```ts
vi.mock('@/lib/prisma', () => ({ prisma: prismaMock }))
```

Inside [`prisma-mock.ts`](../apps/web/tests/helpers/prisma-mock.ts) — so route tests get the mock for free. Override return values per test:

```ts
vi.mocked(prismaMock.user.findUnique).mockResolvedValue(
  createUserFixture({ role: 'ADMIN' })
)
vi.mocked(prismaMock.card.create).mockRejectedValue(new Error('db down'))
```

`$transaction` is pre-wired to invoke the callback with the same mock client (or to await an array of promises). Always call `resetPrismaMock()` in `beforeEach` — `vi.clearAllMocks()` only clears call history, not stored return values.

### MSW — outbound HTTP

Default handlers live in [tests/mocks/handlers.ts](../apps/web/tests/mocks/handlers.ts) and currently mock Alby and Veintiuno. For a one-off `fetch` stub without MSW, use `stubFetch` from [stub-fetch.ts](../apps/web/tests/helpers/stub-fetch.ts). The server is started in [setup.ts](../apps/web/tests/setup.ts) and resets handlers after every test. Override per test:

```ts
import { http, HttpResponse } from 'msw'
import { server } from '@/tests/mocks/server'

it('handles Alby 5xx', async () => {
  server.use(
    http.post('https://api.getalby.com/*', () =>
      HttpResponse.json({ error: 'down' }, { status: 503 })
    )
  )
  // ... call the route, assert
})
```

### Config — `vi.mock('@/lib/config')`

`getConfig()` caches its result, so always mock it explicitly when the code under test reads config. For tests that need to flip env values per case (config/env modules themselves), use `vi.resetModules()` plus dynamic `await import(...)`:

```ts
beforeEach(() => {
  vi.resetModules()
})

it('reads MAINTENANCE_MODE from env', async () => {
  process.env.MAINTENANCE_MODE = 'true'
  const { getConfig } = await import('@/lib/config')
  expect(getConfig().maintenance.enabled).toBe(true)
})
```

For typical tests, use [`createDefaultConfig()`](../apps/web/tests/helpers/route-helpers.ts) to get a sane baseline and override only what matters.

### Logger — must mock before import

`lib/logger.ts` calls `getConfig()` at module load. If a test imports the logger before config is mocked, the logger is built from the real config. Always mock the logger as a no-op in route tests:

```ts
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  withRequestLogging: (fn: any) => fn
}))
```

### Auth — NIP-98 / JWT / unified

Three flavors, all in [auth-helpers.ts](../apps/web/tests/helpers/auth-helpers.ts):

- `mockNip98(pubkey?)` — replaces `validateNip98` with a stub that returns a valid result.
- `mockAdminAuth(pubkey?)` — stubs `validateNip98Auth` from `lib/admin-auth`, the helper of the two NIP-98-only routes.
- `createJwtPayload(overrides)` — builds a payload object for JWT-related assertions.

For route handlers that go through the unified auth chain, mock the function the route calls (`authenticateWithPermission` in most routes, `authenticateWithRole` in some):

```ts
vi.mocked(authenticateWithPermission).mockResolvedValue({
  pubkey: 'a'.repeat(64),
  role: 'ADMIN' as any,
  method: 'nip98'
})
```

### Fixtures — `tests/helpers/fixtures.ts`

Faker-backed factories for the most used Prisma models (see the table below). Always pass overrides for fields the test asserts on; let the rest randomize. This catches accidental coupling to specific data values.

```ts
const card = createCardFixture({ otc: 'test-otc-value' })
const admin = createAdminUserFixture({ pubkey: 'a'.repeat(64) })
```

---

## Helpers reference

| Helper                                     | File                     | Purpose                                        |
| ------------------------------------------ | ------------------------ | ---------------------------------------------- |
| `createNextRequest(url, opts)`             | `api-helpers.ts`         | Build a `NextRequest` for route tests          |
| `assertResponse(res, status)`              | `api-helpers.ts`         | Assert status + parse JSON, throws on mismatch |
| `getResponseJson(res)`                     | `api-helpers.ts`         | Parse JSON without status assertion            |
| `prismaMock`                               | `prisma-mock.ts`         | Deep PrismaClient mock                         |
| `resetPrismaMock()`                        | `prisma-mock.ts`         | Reset mock state in `beforeEach`               |
| `createParamsPromise(params)`              | `route-helpers.ts`       | Wrap dynamic route params (App Router style)   |
| `createDefaultConfig(overrides)`           | `route-helpers.ts`       | Sane `AppConfig` for tests                     |
| `mockNip98(pubkey?)`                       | `auth-helpers.ts`        | Stub NIP-98 validation                         |
| `mockAdminAuth(pubkey?)`                   | `auth-helpers.ts`        | Stub admin auth                                |
| `createJwtPayload(overrides)`              | `auth-helpers.ts`        | Build a JWT payload object                     |
| `createMockRequest(url, opts)`             | `auth-helpers.ts`        | Plain `Request` (not Next-specific)            |
| `createJsonRequest(url, body)`             | `auth-helpers.ts`        | `Request` with JSON body                       |
| `createUserFixture(overrides)`             | `fixtures.ts`            | Faker User                                     |
| `createAdminUserFixture(overrides)`        | `fixtures.ts`            | Faker User with `role: 'ADMIN'`                |
| `createCardFixture(overrides)`             | `fixtures.ts`            | Faker Card                                     |
| `createCardDesignFixture(overrides)`       | `fixtures.ts`            | Faker CardDesign                               |
| `createLightningAddressFixture(overrides)` | `fixtures.ts`            | Faker LightningAddress                         |
| `createSettingsFixture(overrides)`         | `fixtures.ts`            | Faker Settings KV                              |
| `createNtag424Fixture(overrides)`          | `fixtures.ts`            | Faker NTAG424                                  |
| `createRemoteWalletFixture(overrides)`     | `fixtures.ts`            | Faker RemoteWallet                             |
| `createWithdrawLinkFixture(overrides)`     | `fixtures.ts`            | Faker WithdrawLink                             |
| `createNip98Result(pubkey)`                | `auth-helpers.ts`        | A valid NIP-98 validation result               |
| `signedInvoice(opts)`                      | `bolt11.ts`              | A signed BOLT11 invoice for payment tests      |
| `stubFetch(...)`                           | `stub-fetch.ts`          | Replace global `fetch` for one test            |
| `withdrawLinkStore(overrides)`             | `withdraw-link-store.ts` | In-memory stand-in for withdraw link rows      |

---

## Coverage requirements

Coverage is measured over the whole web app: `app/`, `components/`, `lib/`, `plugins/`, `types/` and the root `*.ts` files, tested or not. Generated code, the vendored shadcn primitives, the translation tables and the plugin template are left out. `apps/web/vitest.config.ts` has the exact `include` and `exclude` lists.

The same file enforces the floors, under `coverage.thresholds`: one for the whole app, a higher one for each of `app/api/**`, the server side of `lib/` and `lib/client/**`, and for `components/**` its own, lower one. Read the numbers there; they are not repeated here because they move. They are a ratchet, not a target: a full run with `COVERAGE_RATCHET=1` raises them when coverage has gone up, and nothing lowers them.

**A PR fails CI if coverage falls under any floor.** Run `pnpm --filter @lawallet-nwc/web test:coverage` locally before opening a PR that touches lib or API code. If you intentionally lower coverage (e.g. removing a tested module), call it out in the PR description.

---

## Best practices

1. **Test behavior, not implementation.** Assert what callers observe (return value, response body, side effect on the mock). Do not assert internal call counts unless the side effect _is_ the contract.
2. **One assertion concept per `it`.** Multiple `expect()` lines are fine when they describe one outcome ("response is 200 _and_ body has shape X"); avoid unrelated assertions in one case.
3. **Name tests as sentences.** `it('returns 404 when card is missing')` is better than `it('not found')`.
4. **Always mock at the boundary.** Mock `@/lib/prisma`, `@/lib/config`, `@/lib/logger`, third-party SDKs. Do not mock the module under test — that produces tautological tests.
5. **Use fixtures over literal objects.** Fixtures fill in irrelevant fields with random data, which catches accidental coupling and forces tests to declare what they actually care about.
6. **Reset state in `beforeEach`.** `resetPrismaMock()` + `vi.clearAllMocks()`. Assume nothing carries over from the previous test.
7. **Prefer `mockReset()` over `mockClear()`** when you need to drop both call history and stored return values. `vi.clearAllMocks()` is the former; `vi.resetAllMocks()` is the latter.
8. **Test the unhappy path.** For every public function: golden case, validation failure, auth failure, dependency failure. The error path is where bugs hide.
9. **Keep tests fast.** No real timers, no real network, no real database outside `tests/database/`. The suite has thousands of tests; a slow one is paid for on every run.
10. **Co-locate test data with the test.** Inline fixtures and constants, unless they are reused across files. A test that requires reading three other files to understand is broken.
11. **Skip with intent.** `it.skip()` and `it.todo()` are fine for tracking; CI will surface the count. Never commit `.only()`.

---

## Common pitfalls

**Mocks declared after the import.** `vi.mock()` is hoisted by Vitest, but only when called at the _top_ of a file. Mixing `vi.mock` with imports that depend on it in unexpected order produces silent test failures where the real module loads instead of the mock. Rule of thumb: mocks first, imports second, never the reverse.

**Logger imports at module load.** `lib/logger.ts` calls `getConfig()` synchronously. If a route test doesn't mock the logger, importing the route handler also resolves the real config and builds a real logger. Mock the logger every time.

**`vi.clearAllMocks()` vs `mockReset()`.** `clearAllMocks()` only zeroes call history. If a previous test set `mockResolvedValue(x)` and the next test doesn't override it, `x` carries over. Use `resetPrismaMock()` (which calls `mockReset()` internally) to fully reset Prisma between tests, and `vi.resetAllMocks()` if you need to reset everything.

**Caching in `getConfig` / `getEnv`.** Both cache after first call. To re-read env in a test, use `vi.resetModules()` and dynamic `await import()` so the module is re-loaded with the new env.

**Async route params.** Next.js App Router 15+ requires params to be a `Promise`. Use `createParamsPromise({ id: '...' })` — passing a plain object will compile but explode at runtime.

**MSW `onUnhandledFrame: 'warn'`** (MSW 3 renamed `onUnhandledRequest`). A test that hits an unmocked URL prints a warning but doesn't fail. If a third-party call lands silently in the test logs, add a handler to `mocks/handlers.ts` or `server.use()` it inline.

**`process.env` mutation.** Set in `beforeEach`, restore in `afterEach`. Tests that stomp `process.env` without restoring it leak state into every later test in the file.

---

## Other workspaces

| Workspace          | Runner      | Tests                                         | Run                                         |
| ------------------ | ----------- | --------------------------------------------- | ------------------------------------------- |
| `apps/listener`    | Vitest      | `apps/listener/tests/` (unit and integration) | `pnpm --filter @lawallet-nwc/listener test` |
| `packages/openapi` | Vitest      | `packages/openapi/tests/document.test.ts`     | `pnpm --filter @lawallet-nwc/openapi test`  |
| `apps/cli`         | `node:test` | `apps/cli/tests/`                             | `pnpm --filter @lawallet-nwc/cli test`      |

`packages/shared` and `apps/docs` have no tests. `pnpm test` at the repo root runs every workspace that has a `test` script.

The single-file rule is the same everywhere Vitest is used:

```bash
pnpm --filter @lawallet-nwc/listener exec vitest run tests/<file>.test.ts
```

---

## CI

Two workflows run on every pull request and on every push to `main`.

`.github/workflows/ci.yml`:

| Job             | Command                                                                           | Notes                                                                         |
| --------------- | --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Lint            | `pnpm turbo run lint`, then `pnpm format:check`                                   | ESLint, and Prettier over the whole tree                                      |
| Type Check      | `pnpm turbo run typecheck`                                                        |                                                                               |
| Test            | `pnpm turbo run test:coverage`                                                    | Enforces the coverage thresholds; uploads `lcov.info` to Codecov              |
| Test (Postgres) | `vitest run tests/database --no-file-parallelism`                                 | The Postgres tier against a service container; fails on any skipped test      |
| Docs Drift      | `pnpm docs:check` and `pnpm deploy:check`                                         | Generated docs and deployment env lists match the code                        |
| Build           | `pnpm turbo run build --filter=@lawallet-nwc/web --filter=@lawallet-nwc/listener` | The web app and the listener; no other pull request check builds the listener |

The Codecov upload needs the `CODECOV_TOKEN` repository secret.

`.github/workflows/e2e.yml` runs the Playwright suite on Chromium against a PostgreSQL service container and uploads the HTML report, plus a separate job that runs the benchmarks for reference. See [TESTING-E2E.md](./TESTING-E2E.md).

A pull request into `main` that changes nothing but documentation skips the jobs that only exercise code. "Skipped" on Test, Test (Postgres), Build, Playwright and Benchmarks is expected only when the `Changes / Classify` job printed `code=false`; in any other case a skipped job is a problem.

Before opening a PR, from the repo root:

```bash
pnpm lint
pnpm typecheck
pnpm test:coverage
pnpm docs:check
```

If any of these fail, fix the cause — never disable the check.

---

## Reference

- [Vitest docs](https://vitest.dev)
- [MSW docs](https://mswjs.io/docs)
- [Testing Library](https://testing-library.com)
- [Faker.js](https://fakerjs.dev)
- Codebase examples: [cards.test.ts](../apps/web/tests/integration/api/cards.test.ts), [jwt.test.ts](../apps/web/tests/unit/lib/jwt.test.ts), [config.test.ts](../apps/web/tests/unit/lib/config.test.ts)
