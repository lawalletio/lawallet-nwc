import { createSentryBuildPluginManager } from '@sentry/bundler-plugins/core'
import { defineConfig } from 'tsup'

const authToken = process.env.SENTRY_AUTH_TOKEN || undefined

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm'],
  target: 'node22',
  platform: 'node',
  sourcemap: true,
  clean: true,
  // @lawallet-nwc/shared exports raw TypeScript (no build step) and Node
  // refuses to type-strip under node_modules — it MUST be bundled in.
  noExternal: ['@lawallet-nwc/shared'],
  // Runs once dist/ is on disk (an esbuild plugin runs before tsup writes it,
  // so it finds nothing to upload). Every build stamps a debug ID into the
  // bundle and its map, with no network, so Sentry can pair an event with the
  // map of the exact build that produced it. The map is uploaded only when
  // SENTRY_AUTH_TOKEN is in the build environment.
  async onSuccess() {
    const sentry = createSentryBuildPluginManager(
      {
        org: 'la-crypta',
        project: 'lawallet-listener',
        authToken,
        telemetry: false,
        // A failed upload must not fail the image build, and with it a deploy.
        errorHandler: err => console.warn('[sentry] source maps:', err.message)
      },
      { buildTool: 'tsup', loggerPrefix: '[sentry]' }
    )
    await sentry.injectDebugIds(['dist'])
    if (authToken) {
      await sentry.uploadSourcemaps(['dist'], { prepareArtifacts: false })
    }
  }
})
