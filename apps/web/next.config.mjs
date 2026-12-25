// Dev-only: hosts allowed to reach the dev server's internal resources
// (HMR, RSC, server actions). Next 16 blocks these from any non-localhost
// origin by default, which makes the app behave differently through a tunnel
// than on localhost. Extend the list with the comma-separated
// ALLOWED_DEV_ORIGINS env var (e.g. in .env.local). No effect on production.
const allowedDevOrigins = [
  'agustin.masize.com',
  // cloudflared quick tunnels (random *.trycloudflare.com per run).
  '*.trycloudflare.com',
  'someone-taxes-powell-fans.trycloudflare.com',
  ...(process.env.ALLOWED_DEV_ORIGINS?.split(',')
    .map(s => s.trim())
    .filter(Boolean) ?? [])
]

import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { withSentryConfig } from '@sentry/nextjs/config'

const __dirname = dirname(fileURLToPath(import.meta.url))

// Content-Security-Policy for every response. Network directives stay wide on
// purpose: the wallet talks to user-chosen Nostr relays (wss://, or ws:// on a
// LAN relay), LNURL callbacks on arbitrary domains, and Sentry; avatars come
// from anywhere. What it does lock down is where scripts load from, plugins
// (object-src), <base> hijacking, form targets and framing.
// ponytail: 'unsafe-inline' scripts, because Next's inline bootstrap needs it
// without per-request nonces (which force dynamic rendering). Move to a
// nonce-based script-src in proxy.ts if that trade-off changes.
const isDev = process.env.NODE_ENV !== 'production'
const csp = [
  "default-src 'self'",
  // googletagmanager: optional GA (components/analytics/google-analytics.tsx).
  // va.vercel-scripts.com: Speed Insights' debug script in dev.
  // wasm-unsafe-eval: the dotlottie runtime. unsafe-eval: React dev tooling.
  `script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'${isDev ? " 'unsafe-eval'" : ''} https://www.googletagmanager.com https://va.vercel-scripts.com`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' https: http: data: blob:",
  "font-src 'self' data:",
  "media-src 'self' data: blob:",
  "connect-src 'self' https: http: wss: ws: data: blob:",
  // blob: — the Bull Bitcoin receipt PDF preview.
  "frame-src 'self' blob:",
  "worker-src 'self' blob:",
  "manifest-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'"
].join('; ')

const securityHeaders = [
  { key: 'Content-Security-Policy', value: csp },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  // camera: the in-app QR scanner.
  {
    key: 'Permissions-Policy',
    value: 'camera=(self), microphone=(), geolocation=()'
  }
  // No Strict-Transport-Security: Vercel already sends one, and self-hosted
  // LAN installs (StartOS `https://*.local` with its own root CA, self-signed
  // proxies) would lock users out of clicking past the cert warning.
]

/** @type {import('next').NextConfig} */
const nextConfig = {
  images: {
    unoptimized: true
  },
  typescript: {
    // `pnpm typecheck` runs `next typegen && tsc --noEmit`, which checks the
    // same program this would (app code plus the generated `.next/types`
    // route validator) and additionally covers tests and e2e. Re-running the
    // compiler here only duplicates ~20s of work per build.
    ignoreBuildErrors: true
  },
  // Next 16.3 + Vercel's injected adapter no longer emit
  // `.next/next-server.js.nft.json`, but `output: 'standalone'` still opens
  // it unguarded (vercel/next.js#96646). Vercel ignores the standalone
  // directory anyway; keep it for Docker / Umbrel / Start9.
  output: process.env.VERCEL ? undefined : 'standalone',
  // Pin the file-tracing root to the monorepo root (apps/web -> ../..).
  // Without this Next infers the root from the nearest lockfile, which in a
  // nested git worktree resolves to the OUTER repo and bloats the standalone
  // path. Pinning it keeps the standalone layout deterministic (apps/web/
  // server.js) so the Dockerfile COPY stays correct, and silences the
  // "inferred workspace root" warning.
  outputFileTracingRoot: join(__dirname, '../..'),
  // `import.meta.glob('…/docs/changelogs/*.md', { query: '?raw' })` loads the
  // release notes as strings for the What's New dialog (lib/client/changelog.ts).
  turbopack: {
    rules: {
      '*.md': { condition: { query: '?raw' }, type: 'text' }
    }
  },
  allowedDevOrigins,
  experimental: {
    // Off: with it on, `next dev` writes a block into AGENTS.md telling coding
    // agents to follow the upgrade reminders the Next CLI prints, and a
    // reminder can stop `next dev` or `next build` when an agent runs it.
    // Upgrades here go through the dependency audit and a reviewed PR.
    agentUpgrade: false,
    // Barrel-heavy packages: import only the modules actually used.
    optimizePackageImports: ['nostr-tools', '@nostrify/nostrify']
  },
  poweredByHeader: false,
  async headers() {
    return [
      { source: '/:path*', headers: securityHeaders },
      {
        // The OAuth consent page (never framable — covered by the global
        // frame-ancestors): its URL carries OAuth parameters that must not
        // leak through the Referer header. Listed after the global rule so
        // this Referrer-Policy wins.
        source: '/oauth/:path*',
        headers: [{ key: 'Referrer-Policy', value: 'no-referrer' }]
      },
      {
        // The dotlottie runtime is versioned in its file name, so it never
        // changes under the same URL.
        source: '/animations/:file(dotlottie-player-.+\\.wasm)',
        headers: [
          {
            key: 'Cache-Control',
            value: 'public, max-age=31536000, immutable'
          }
        ]
      }
    ]
  },
  async redirects() {
    return [
      // `/wallet/nostr-login` was the signup chooser's path from v0.10.0
      // through v2.0.0 before it was renamed to `/wallet/signup`. It shipped
      // in released builds, so bookmarks and external links to it exist;
      // 308 keeps them working instead of 404ing.
      {
        source: '/wallet/nostr-login',
        destination: '/wallet/signup',
        permanent: true
      }
    ]
  },
  async rewrites() {
    return [
      {
        source: '/.well-known/lnurlp/:username',
        destination: '/api/lud16/:username'
      }
    ]
  }
}

// Sourcemap upload only activates when SENTRY_AUTH_TOKEN is present in the
// build env; without it this wrapper is inert at runtime.
export default withSentryConfig(nextConfig, {
  org: 'la-crypta',
  project: 'lawallet-web',
  silent: !process.env.CI,
  // Session Replay is never enabled, so drop its iframe/shadow-DOM/worker code.
  bundleSizeOptimizations: {
    excludeDebugStatements: true,
    excludeReplayIframe: true,
    excludeReplayShadowDom: true,
    excludeReplayWorker: true
  },
  // Also upload maps for node_modules / Next internals, so framework frames
  // (React DOM errors) resolve instead of showing minified chunks.
  widenClientFileUpload: true,
  sourcemaps: { delete: true },
  // Records each build as a deploy against its release (Sentry ▸ Releases ▸
  // Deploys), so a spike can be read against "what shipped when". Only runs
  // when SENTRY_AUTH_TOKEN is present — a no-op for forks and self-hosters.
  release: {
    deploy: {
      env: process.env.VERCEL_ENV ?? process.env.NODE_ENV ?? 'development',
      url: process.env.VERCEL_URL && `https://${process.env.VERCEL_URL}`
    }
  }
})
