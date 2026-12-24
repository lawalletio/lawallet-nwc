import { rmSync } from 'node:fs'
import { createSentryBuildPluginManager } from '@sentry/bundler-plugins/core'
import { defineConfig } from 'tsup'

const authToken = process.env.SENTRY_AUTH_TOKEN || undefined
// The plugin files a map uploaded without a release under one named
// "undefined", so there is no upload without a name.
const release = process.env.SENTRY_RELEASE || undefined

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
  // SENTRY_AUTH_TOKEN and SENTRY_RELEASE are in the build environment. Once
  // Sentry has it, it is removed from dist: `node --enable-source-maps` would
  // otherwise rewrite the frames, and Sentry pairs a frame with an uploaded
  // map only while it still points at the bundle. A failed upload keeps the
  // map, so Node goes on mapping stack traces itself.
  async onSuccess() {
    const sentry = createSentryBuildPluginManager(
      {
        org: 'la-crypta',
        project: 'lawallet-listener',
        authToken,
        release: { name: release },
        telemetry: false,
        // A failed upload must not fail the image build, and with it a deploy.
        errorHandler: err => console.warn('[sentry] source maps:', err.message)
      },
      { buildTool: 'tsup', loggerPrefix: '[sentry]' }
    )
    await sentry.injectDebugIds(['dist'])
    if (!authToken) return
    if (!release) {
      console.warn(
        '[sentry] source maps not uploaded: SENTRY_RELEASE is not set'
      )
      return
    }
    const { uploaded } = await sentry.uploadSourcemaps(['dist'], {
      prepareArtifacts: false
    })
    if (uploaded) rmSync('dist/index.js.map')
  }
})
