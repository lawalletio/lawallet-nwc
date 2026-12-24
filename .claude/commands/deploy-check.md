---
description: Verify every deployment template carries the env vars the code needs — run after adding, renaming or removing an env var
---

1. `pnpm deploy:check` (`scripts/check-deployment-env.mjs`). It compares
   `apps/web/.env.example`, both compose files, the installer
   (`apps/cli/src/`), `netlify.toml`, the listener Dockerfile and the published
   env reference (`apps/docs/content/docs/deploy/environment.mdx`).
2. On failure, the message names the file and the variable. Fix the template,
   not the check: a new variable goes in `apps/web/lib/config/env.ts` (or
   `apps/listener/src/env.ts`), `apps/web/.env.example`, the compose files and
   the env reference page.
3. Before a release also run the strict form the release workflow uses, which
   fetches the externally hosted packages and fails if one lacks a required
   secret: `STRICT_EXTERNAL_PACKAGES=1 pnpm deploy:check` (needs network).
4. Report pass/fail per run. Do not edit the external package repositories
   from here; name what they are missing.
