# apps/web — Next.js app (frontend + REST API + LUD-16)

The `@/*` path alias maps to **this directory** (`apps/web/`), not `src/`.
Top-level dirs: `app/` (App Router), `lib/`, `components/`, `types/`,
`tests/`, `prisma/`, `mocks/` (fixed-ID mock data), `e2e/` (Playwright).

## Auth (dual method)

- **NIP-98**: `Authorization: Nostr <base64-event>` — validated in `lib/nip98.ts`
- **JWT**: `Authorization: Bearer <jwt>` — minted at `POST /api/jwt`
  (`lib/jwt.ts`, issuer `lawallet-nwc`, audience `lawallet-users`) and verified
  by the same module
- `lib/auth/unified-auth.ts` detects the method from the header and resolves
  the role (`lib/auth/resolve-role.ts`: DB + Settings root fallback)
- **RBAC**: roles USER < VIEWER < OPERATOR < ADMIN with granular permissions in
  `lib/auth/permissions.ts`; gate routes with `authenticateWithRole()` /
  `authenticateWithPermission()` from `lib/auth/unified-auth.ts`
- Device tokens for QR-paired devices: `lib/auth/device-token.ts`

## API routes (`app/api/`)

Resources: activation-tokens, activity, admin, auth, card-designs, cards, dev,
events (SSE), health, invoices, jwt, lightning-addresses, lud16 (public LUD-16

- LUD-12/21), openapi.json, remote-connections, remote-wallets, settings,
  setup, users, wallet.

Every handler is wrapped in `withErrorHandling()` from
`types/server/error-handler.ts` and validates input via
`validateBody`/`validateQuery`/`validateParams` from
`lib/validation/middleware.ts` (Zod schemas come from
`@lawallet-nwc/shared` via the `lib/validation/schemas.ts` shim).

Errors all extend `ApiError` (`types/server/errors.ts`): Validation(400),
Authentication(401), Authorization(403), NotFound(404), Conflict(409),
PayloadTooLarge(413), TooManyRequests(429), ServiceUnavailable(503).

Other middleware: `lib/middleware/rate-limit.ts` (in-memory),
`lib/middleware/request-limits.ts` (body size), `lib/middleware/maintenance.ts`
(global toggle, admins bypass).

## Extensibility pattern (copy this, don't invent new ones)

`lib/wallet/drivers/` is THE pluggable-integration pattern: a module-level
registry Map (`registry.ts`), self-registration at import time (`index.ts`),
and a per-driver Zod `configSchema` validating a JSON config column
(`types.ts`). Adding a wallet type = new module + `registerDriver()` call,
zero call-site changes.

## Database

PostgreSQL via Prisma; schema `prisma/schema.prisma`; client generated into
`lib/generated/prisma` (never edit). Seed: `pnpm seed` (ts-node
`prisma/seed.ts`, also wired as `prisma db seed` via `prisma.config.ts`).
Migrations run against the per-checkout DB from `.env.local`
(see `scripts/dev-worktree.mjs`).

## Frontend

- shadcn/ui + Radix + Tailwind 4 (config lives in `app/globals.css` `@theme`); forms are plain React state + Zod
- Look and feel: see **Design system** below — read it before styling anything
- Provider stack in `app/providers.tsx`: AuthProvider → SSEProvider →
  ThemeProvider → NostrProfileProvider (the Toaster sits inside)
- Auth context: `components/admin/auth-context.tsx` (JWT in memory +
  localStorage, auto-refresh, Nostr signer integration)
- Client hooks in `lib/client/hooks/` (`use-api`, `use-cards`, `use-settings`,
  `use-sse`, …); SSE events stream from `app/api/events/`
- Real-time: `lib/events/event-bus.ts` is an in-process SSE broadcast bus —
  it pushes to connected EventSource clients, it is NOT a server-side handler
  dispatcher. Event names + permission gating: `lib/events/event-types.ts` +
  `EVENT_PERMISSION_MAP` (a total Record — adding an event type without a map
  entry is a compile error).
- i18n (`/wallet` only; admin stays English): never hard-code wallet copy —
  `const t = useT()` from `lib/client/i18n`, then `t.<namespace>.<key>`.
  Add the key to `lib/client/i18n/en/<ns>.ts` AND `es/<ns>.ts` (typed
  against `en`, so a missing translation is a compile error); interpolation
  is a function value. English is bundled; other locales are lazy chunks.
  New locale = `LOCALES` entry + loader + `<locale>/` folder.

## Design system (LaWallet brand kit)

The rules are `DESIGN.md` (this directory) — the brand kit's own file. It,
`app/brand/tokens.css`, the logos, favicons, PWA icons and
`public/brand/symbols/` are **vendored**: never edit them, run
`pnpm brand:sync [ref]` (repo root; source recorded in `app/brand/SOURCE.json`).
It bumps `CACHE_VERSION` in `public/sw.js` when a file changes, because the
service worker serves logos and icons cache-first at fixed URLs.

- **Dark only.** Canvas is Night (`bg-background`). There is no light theme.
- **One tone per page**, used as light and as the primary fill. It is
  `--lw-tone` (+ `-rgb`, `-light`, `-pool-rgb`): the community's brand colour
  by default (white-label, `lib/client/theme-presets.ts` → `--lw-brand*`), or
  a network's own colour inside `data-tone="ln | btc | usdt | bank"`. A screen
  that is about one network renders `<PageTone tone="…" />`
  (`components/ui/page-tone.tsx`): it sets the attribute on `<html>`, so the
  page's light, the shell and every portalled overlay follow. Another network
  colour appears only on an element that names that network
  (`text-lw-bitcoin`, `bg-lw-tether`…).
- **Never hard-code a colour, radius, duration or easing.** Use the semantic
  Tailwind names mapped in `app/globals.css` (`bg-primary`, `text-tone-light`,
  `text-muted-foreground` = 60% white, `text-subtle` = 50% white and the floor,
  `border-border`, `text-success | danger | warning`) or `var(--lw-*)`.
  `rounded-md/lg/xl/2xl/3xl/4xl` = small 10 / tile 14 / control 16 / panel 24 /
  card 28 / sheet 30, all scaled by the community's rounding; `rounded-pill`
  for buttons, chips and badges; `rounded-full` only for true circles.
- **Depth is light on glass**, never a drop shadow under a card and never a
  coloured glow. Surfaces are utilities: `lw-card` (cards, panels), `lw-inset`
  (a quieter panel inside one), `lw-glass` (quiet controls), `lw-bar` (the
  floating app bar), `lw-fill` (the primary fill), `lw-tint` (a panel in the
  tone; add `lw-tint-success | warning | danger` for a state), `lw-field`
  (inputs), `lw-float` / `lw-dialog` (the only surfaces that cast a shadow),
  `lw-scrim` (behind an overlay), `lw-hairline` (a divider's border colour),
  `lw-card-art` (the physical card's ratio and corners, whatever the
  community rounding; on an element that also sets a radius add
  `rounded-[5%/7.93%]`), `lw-backdrop` / `lw-backdrop-soft` (the page's light:
  a fixed layer behind the host, so the host and its ancestors must not paint
  a background or carry a transform). Reach for a utility or a primitive
  (`Alert` has `destructive | warning | success`, pass `role="status"` for a
  static notice; `Badge` has `tone | success | warning | destructive`) before
  writing the recipe inline.
- **Type**: Geist + Geist Mono. `lw-display`, `lw-headline`, `lw-label`
  (+ `lw-label-slashes` for a `// EYEBROW`), `lw-balance` (tabular amounts).
  Sentence case; a sentence headline ends with a full stop.
- **Buttons** (`components/ui/button.tsx`) are pills, 56 / 46 / 34 tall:
  `default` = primary (one per viewport), `secondary` = glass, `outline` =
  quiet rim, `ghost` = text, `destructive`, `link`; `size="icon" | "icon-sm"`.
- **Motion**: opacity and transform only. `duration-80` press, `-140` controls
  (the default for every `transition-*`), `-200` enter/exit, `-300` screens
  and overlays; `ease-ui | pop | out | in | in-out`;
  `animate-fade | fade-in | pop | drop | rise`, `stagger-in` on a list and
  `stagger-rise` on a screen's intro (70–80ms apart, five at most); dialogs
  carry `modal-pop`. Celebrations: `animate-success-pop`, `animate-ring-once`;
  `animate-ring-expand` is the one live loop a viewport may run (not
  Tailwind's `animate-ping`). Only a payment gets a long animation. Reduced
  motion is handled globally. Tailwind v4 gotcha: `scale-*`, `translate-*` and `rotate-*` set
  the CSS properties of those names, not `transform`, so an arbitrary
  transition list must name them (`transition-[scale,opacity]`) or the change
  snaps; `transition-transform` covers all four.
- State colours never stand alone: pair with an icon, a sign or a word.
  Icons are Lucide; the 13 brand symbols are `<BrandSymbol name="…" />`.

## Testing (Vitest 5 + MSW + happy-dom)

- Unit `tests/unit/`, integration `tests/integration/api/`, component tests
  colocated under `tests/unit/components/`
- Helpers: `tests/helpers/` (auth-helpers, api-helpers, fixtures, prisma-mock,
  route-helpers); MSW server: `tests/mocks/server.ts`
- Mock config with `vi.mock('@/lib/config')`, DB with `vi.mock('@/lib/prisma')`
- prisma-mock uses `createModelMock()` per model; call `resetPrismaMock()` in
  beforeEach (`mockReset` + re-applied `$transaction`)
- **Logger gotcha**: `lib/logger.ts` calls `getConfig()` at module load — mock
  config BEFORE importing anything that imports the logger
- Config/env tests: `vi.resetModules()` + a dynamic `import()` to bust the
  module cache
- App Router params: `createParamsPromise()` from route-helpers
- Coverage counts every source file; the gates are per-area floors in
  `vitest.config.ts` that only move up
  (`COVERAGE_RATCHET=1 pnpm --filter @lawallet-nwc/web test:coverage` raises
  them; the root `pnpm test:coverage` does not, Turbo strips the variable)
- New server tests mock config and logger with `tests/helpers/module-mocks.ts`

## Withdraw links (reference: `docs/services/WITHDRAW-LINKS.md`)

- Single-use LUD-03 vouchers: `lib/withdraw-links/` (one atomic claim gate in
  `claim.ts` for every claim path), landing `app/w/[token]`.
- A timeout or unknown error keeps a claim PENDING; only
  `PRE_FLIGHT_REJECTIONS` (`lib/wallet/payment-outcome.ts`) or a lookup proving
  failure may release it. A lookup proves failure only if the wallet has
  reported `failed` (`expired` alone proves nothing), at least 24 hours have
  passed since the claim, and the invoice has expired. A claim the server
  itself refused before dispatch (nothing was sent) is released the same way as
  a pre-flight rejection. Never weaken this: it is the double-spend guard.

## MCP server + OAuth (reference: `docs/MCP.md`)

- `app/api/mcp/` (`/api/mcp` authenticated, `/api/mcp/public` anonymous) →
  `lib/mcp/protocol.ts` (JSON-RPC, both protocol eras) → `caller.ts` (OAuth
  `lwat_` token or session/device JWT) → `tools.ts`. REST operations run
  in-process via `dispatch.ts`; `wallet-tools.ts` holds the only spend path
  (`wallet_pay_invoice` + ledger); `redact.ts` scrubs every result.
- OAuth 2.1 server: `lib/oauth/`, `app/api/oauth/**`, `app/.well-known/oauth-*`;
  consent page `app/oauth/authorize` + `components/oauth/`.
- **Classify every new OpenAPI operation** in `OPERATION_POLICY`
  (`lib/mcp/policy.ts`) as read, write or excluded — `policy.test.ts` fails
  otherwise. Exclude anything that moves funds or changes where they go.
- `lib/mcp/route-manifest.ts` is generated: run `pnpm docs:sync` (repo root)
  after adding, moving or deleting a route; `pnpm docs:check` fails when stale.

<!-- BEGIN:nextjs-agent-rules -->

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
