# Postgres tier

`*.postgres.test.ts` run against a real PostgreSQL: unique constraints, raw
SQL claims, advisory locks and transactions that the Prisma mock cannot
reproduce. `pnpm test` skips them; CI runs them in the `Test (Postgres)` job.

## Running them locally

They only run against a disposable database whose name ends in `_test` or
`_e2e`. Each file checks that suffix and skips itself otherwise.

```bash
docker run -d --name lawallet-pg-test -p 55432:5432 \
  -e POSTGRES_USER=ci -e POSTGRES_PASSWORD=ci -e POSTGRES_DB=lawallet_test postgres:15

export DATABASE_URL=postgresql://ci:ci@localhost:55432/lawallet_test
export CARD_PAYMENT_TEST_DATABASE_URL=$DATABASE_URL
export NWC_VAULT_TEST_DATABASE_URL=$DATABASE_URL
export NWC_VAULT_SECRET=ci-nwc-vault-secret-minimum-32-characters
export JWT_SECRET=ci-build-secret-minimum-32-characters-long

cd apps/web
E2E_DATABASE_URL=$DATABASE_URL npx prisma migrate deploy
npx vitest run tests/database --no-file-parallelism
```

- Keep the `E2E_DATABASE_URL=` prefix on the migrate step. `prisma.config.ts`
  loads `apps/web/.env.local` over the environment, so on a bootstrapped
  checkout a bare `prisma migrate deploy` migrates your dev database and leaves
  the throwaway one empty. `prisma.config.ts` prefers `E2E_DATABASE_URL` over
  `DATABASE_URL`, and the bootstrap does not write it to `.env.local`. If you
  added it there yourself, that value wins: remove it first.
- `CARD_PAYMENT_TEST_DATABASE_URL` gates every file except the vault one,
  which reads `NWC_VAULT_TEST_DATABASE_URL`.
- `--no-file-parallelism` is required: the files share the database and two of
  them rewrite the singleton proxy config row.
- Never point these variables at a database you care about: the files delete
  the rows they create, and some rewrite shared rows such as the proxy config.

## Writing one

- Name it `<what>.postgres.test.ts` in this folder and guard it with
  `describe.skipIf` on the URL suffix, like the files here.
- If the code under test imports `@/lib/prisma`, mock that module with a client
  bound to the guarded URL (see `proxy-destination-change.postgres.test.ts`).
  The shared client connects to `DATABASE_URL`, which the suffix check does not
  cover.
- CI fails if any test of the tier is skipped, and if a `*.postgres.test.ts`
  file anywhere in the repository did not run.
