import { vi } from 'vitest'

type StorageMethod = 'getItem' | 'setItem' | 'removeItem' | 'key' | 'clear'

/**
 * Makes the given `localStorage` / `sessionStorage` methods throw, the way a
 * full quota or a private-mode browser does. Everything else keeps working
 * against the real storage. Undo with `vi.unstubAllGlobals()` in `afterEach`.
 *
 * Do not spy on `Storage.prototype` for this: happy-dom binds each method to
 * the instance the first time it is read, so a prototype spy only takes
 * effect on a storage nobody has touched yet and the test passes for nothing.
 */
export function blockStorage(
  kind: 'localStorage' | 'sessionStorage',
  methods: StorageMethod[],
  error: Error = new DOMException('storage blocked', 'QuotaExceededError')
): void {
  const real = window[kind]
  const blocked = new Proxy(real, {
    get(target, property) {
      if ((methods as (string | symbol)[]).includes(property)) {
        return () => {
          throw error
        }
      }
      const value = Reflect.get(target, property)
      return typeof value === 'function' ? value.bind(target) : value
    }
  })
  vi.stubGlobal(kind, blocked)
}
