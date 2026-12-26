import { beforeAll, afterAll, afterEach } from 'vitest'
import { server } from './mocks/server'

// Relay names in tests exist in no DNS, and tests make no lookups. The relay
// guard's own tests turn it back on with `vi.stubEnv(…, 'false')`.
process.env.NWC_ALLOW_PRIVATE_RELAYS = 'true'

// Start MSW server before all tests
beforeAll(() => {
  server.listen({ onUnhandledFrame: 'warn' })
})

// Reset handlers after each test
afterEach(() => {
  server.resetHandlers()
})

// Close MSW server after all tests
afterAll(() => {
  server.close()
})
