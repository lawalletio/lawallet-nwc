# syntax=docker/dockerfile:1

# ── Build base: Node.js 24 (Debian Trixie Slim) + pnpm via corepack ────
FROM node:24-trixie-slim AS base
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable

# ── deps: full install (dev deps needed for the tsup build) ────────────
FROM base AS deps
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/listener/package.json ./apps/listener/package.json
COPY packages/shared/package.json ./packages/shared/package.json
RUN pnpm install --frozen-lockfile --filter=@lawallet-nwc/listener...

# ── proddeps: production-only node_modules for the runtime image ───────
FROM base AS proddeps
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/listener/package.json ./apps/listener/package.json
COPY packages/shared/package.json ./packages/shared/package.json
RUN pnpm install --frozen-lockfile --prod --filter=@lawallet-nwc/listener...

# ── builder: bundle src (+ @lawallet-nwc/shared, which ships raw TS) ────
FROM base AS builder
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/apps/listener/node_modules ./apps/listener/node_modules
# Shared ships raw TS and depends on @asteasolutions/zod-to-openapi. tsup
# resolves that from packages/shared/node_modules; omitting it fails the
# listener image build even though the full-monorepo turbo build is green.
COPY --from=deps /app/packages/shared/node_modules ./packages/shared/node_modules
COPY apps/listener ./apps/listener
COPY packages/shared ./packages/shared
# tsup stamps a Sentry debug ID into the bundle. When the builder supplies the
# SENTRY_AUTH_TOKEN BuildKit secret and --build-arg SENTRY_RELEASE it also
# uploads the bundle's source map under that release, then removes the map
# from dist. The secret is mounted for this step only and never lands in a
# layer. The same build arg is baked into the runner stage below, so events
# and the uploaded map carry one release name.
ARG SENTRY_RELEASE=""
RUN --mount=type=secret,id=SENTRY_AUTH_TOKEN \
    SENTRY_AUTH_TOKEN="$(cat /run/secrets/SENTRY_AUTH_TOKEN 2>/dev/null || true)" \
    SENTRY_RELEASE="$SENTRY_RELEASE" \
    pnpm --filter=@lawallet-nwc/listener build

# ── runner: minimal runtime (node + prod deps + dist bundle) ───────────
FROM node:24-trixie-slim AS runner
WORKDIR /app

# curl: the docker-compose healthcheck curls /health from inside the container.
RUN apt-get update \
    && apt-get install -y --no-install-recommends curl \
    && rm -rf /var/lib/apt/lists/* \
    && addgroup --system --gid 1001 nodejs \
    && adduser --system --uid 1001 listener

COPY --from=proddeps /app/node_modules ./node_modules
COPY --from=proddeps /app/apps/listener/node_modules ./apps/listener/node_modules
# The workspace symlink target for @lawallet-nwc/shared (unused at runtime —
# the bundle inlines it — but keeps the node_modules tree link-complete).
COPY --from=builder /app/packages/shared ./packages/shared
COPY --from=builder /app/apps/listener/dist ./apps/listener/dist
COPY --from=builder /app/apps/listener/package.json ./apps/listener/package.json
RUN chown -R listener:nodejs /app

USER listener
ENV NODE_ENV=production
# Baked at build time so every event carries the release it came from — that
# is what Sentry needs to track release health and deploys. Empty unless the
# builder passes --build-arg SENTRY_RELEASE=<git sha>.
ARG SENTRY_RELEASE=""
ENV SENTRY_RELEASE=$SENTRY_RELEASE
EXPOSE 4100

WORKDIR /app/apps/listener
# --enable-source-maps: tsup emits a .map file into dist (copied above), so
# Node maps stack traces itself, in logs and in Sentry, with no upload.
# A build that uploaded the map to Sentry ships no .map file: the flag then
# has nothing to read, frames keep pointing at dist/index.js, and Sentry pairs
# them with the uploaded map.
CMD ["node", "--enable-source-maps", "dist/index.js"]
