import '@testing-library/jest-dom/vitest'
// Register IndexedDB polyfills on `globalThis` so cache modules backed
// by IDB run unchanged under happy-dom (which doesn't ship its own IDB).
// Side-effect import — must run before any test or module under test
// references `indexedDB`.
import 'fake-indexeddb/auto'
import './setup.node'
