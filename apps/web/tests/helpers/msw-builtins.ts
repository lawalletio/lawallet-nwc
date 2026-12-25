/**
 * Lets MSW intercept code that does `import { request } from 'node:https'`.
 *
 * MSW patches `request` on the http/https module objects when the server
 * starts, but a named ESM import of a builtin keeps the original function.
 * This returns the module with `request` read off the module object at call
 * time:
 *
 *   vi.mock('node:https', async original =>
 *     (await import('@/tests/helpers/msw-builtins')).interceptable(
 *       await original()
 *     )
 *   )
 */
export function interceptable<
  T extends { request: (...args: never[]) => unknown }
>(actual: T): T {
  const live = (actual as T & { default: T }).default
  return {
    ...actual,
    request: (...args: Parameters<T['request']>) => live.request(...args)
  }
}
