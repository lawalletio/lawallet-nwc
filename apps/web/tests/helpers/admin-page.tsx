import { vi, type Mock } from 'vitest'
import { Role } from '@/lib/auth/permissions'
import type { AuthContextValue } from '@/components/admin/auth-context'
import { sessionOf } from '@/tests/helpers/admin-session'
import { resetHarness } from '@/tests/helpers/client-hooks'

/**
 * Harness for page-level tests under `tests/unit/app/`: the page runs with
 * its real hooks and API client (MSW plays the server, see `client-hooks`),
 * a signed-in session of a chosen role, and a router the test can read.
 *
 *   vi.mock('next/navigation', async () =>
 *     (await import('@/tests/helpers/admin-page')).navigationMock()
 *   )
 *   vi.mock('@/components/admin/auth-context', async () =>
 *     (await import('@/tests/helpers/admin-page')).authContextMock()
 *   )
 *   vi.mock('@/components/ui/sidebar', async () =>
 *     (await import('@/tests/helpers/admin-page')).sidebarMock()
 *   )
 *   vi.mock('@/components/admin/stat-card', async () =>
 *     (await import('@/tests/helpers/admin-page')).statCardMock()
 *   )
 *
 * Call `clearApiCache()` and `resetPage()` in `beforeEach`.
 */
export const nav: {
  router: Record<'push' | 'replace' | 'back' | 'prefetch', Mock>
  pathname: string
  search: string
  params: Record<string, string>
  isMobile: boolean
} = {
  /** One object for the whole run, like Next's: effects depend on it. */
  router: {
    push: vi.fn(),
    replace: vi.fn(),
    back: vi.fn(),
    prefetch: vi.fn()
  },
  pathname: '/admin',
  /** Query string without the `?`. */
  search: '',
  params: {},
  /** The desktop topbar by default; the phone one carries Back. */
  isMobile: false
}

export function navigationMock() {
  return {
    useRouter: () => nav.router,
    usePathname: () => nav.pathname,
    useSearchParams: () => new URLSearchParams(nav.search),
    useParams: () => nav.params
  }
}

export function sidebarMock() {
  return {
    useSidebar: () => ({ isMobile: nav.isMobile, setOpenMobile: () => {} })
  }
}

/**
 * `StatCard` as a named group, so a page test reads the figure the page
 * computed with `within(screen.getByRole('group', { name: 'Responses' }))`.
 * A loading card shows no figure at all.
 */
export function statCardMock() {
  return {
    StatCard: ({
      title,
      value,
      unit,
      description,
      loading,
      href
    }: {
      title: string
      value: string | number | undefined
      unit?: string
      description?: string
      loading?: boolean
      href?: string
    }) => (
      <div role="group" aria-label={title} aria-busy={!!loading}>
        {loading ? null : (
          <strong>
            {value ?? '—'}
            {unit ? ` ${unit}` : ''}
          </strong>
        )}
        {description ? <p>{description}</p> : null}
        {href ? <a href={href}>Open {title}</a> : null}
      </div>
    )
  }
}

let session: AuthContextValue = sessionOf(Role.ADMIN)

/** Who is looking at the page. Permissions follow the real role map. */
export function signInAs(
  role: Role | null,
  overrides: Partial<AuthContextValue> = {}
): AuthContextValue {
  session = sessionOf(role, overrides)
  return session
}

export function authContextMock() {
  return { useAuth: () => session }
}

/** An ADMIN on `/admin`, no declared API route (undeclared ones answer 501). */
export function resetPage() {
  resetHarness()
  for (const fn of Object.values(nav.router)) fn.mockReset()
  nav.pathname = '/admin'
  nav.search = ''
  nav.params = {}
  nav.isMobile = false
  signInAs(Role.ADMIN)
}
