import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { server } from '@/tests/mocks/server'
import { respond, respondError } from '@/tests/helpers/client-hooks'

vi.mock('@/components/admin/auth-context', () => ({ useAuth: vi.fn() }))
vi.mock('@/lib/client/cache/session-cache', () => ({
  clearSessionCaches: vi.fn(async () => {})
}))

import { ImpersonateUserButton } from '@/components/admin/impersonate-user-button'
import { useAuth } from '@/components/admin/auth-context'
import { Role } from '@/lib/auth/permissions'
import { sessionOf } from '@/tests/helpers/admin-session'

const JWT_KEY = 'lawallet-jwt'
const METHOD_KEY = 'lawallet-login-method'
const SECRET_KEY = 'lawallet-signer-secret'
const RETURN_KEY = 'lawallet-impersonator-return'
const TARGET = 'b'.repeat(64)
const LABEL = 'Impersonate user (dev)'

// The component leaves the page by assigning `window.location.href`.
const location = { href: 'http://localhost:3000/admin/users' }

function renderButton(
  role: Role,
  props: { showLabel?: boolean; onRowClick?: () => void } = {}
) {
  vi.mocked(useAuth).mockReturnValue(sessionOf(role))
  return render(
    <div onClick={props.onRowClick}>
      <ImpersonateUserButton pubkey={TARGET} showLabel={props.showLabel} />
    </div>
  )
}

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem(JWT_KEY, 'admin.jwt')
  localStorage.setItem(METHOD_KEY, 'nsec')
  localStorage.setItem(SECRET_KEY, 'nsec1admin')
  location.href = 'http://localhost:3000/admin/users'
  vi.stubGlobal('location', location)
  vi.stubEnv('NODE_ENV', 'development')
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('ImpersonateUserButton', () => {
  it('is not rendered outside development, even for an admin', () => {
    vi.stubEnv('NODE_ENV', 'production')
    renderButton(Role.ADMIN)

    expect(screen.queryByRole('button', { name: LABEL })).toBeNull()
  })

  it.each([Role.OPERATOR, Role.VIEWER, Role.USER])(
    'is not rendered for a %s in development',
    role => {
      renderButton(role)

      expect(screen.queryByRole('button', { name: LABEL })).toBeNull()
    }
  )

  it("swaps in the user's session, keeps the admin's to return to, and opens the wallet", async () => {
    const user = userEvent.setup()
    const seen = respond('post', '/api/dev/impersonate', {
      token: 'impersonated.jwt'
    })
    renderButton(Role.ADMIN)

    await user.click(screen.getByRole('button', { name: LABEL }))

    await waitFor(() => expect(location.href).toBe('/wallet'))
    expect(seen).toHaveLength(1)
    expect(seen[0].body).toEqual({ pubkey: TARGET })
    expect(seen[0].authorization).toBe('Bearer admin.jwt')
    expect(localStorage.getItem(JWT_KEY)).toBe('impersonated.jwt')
    // A pure-JWT session: the admin's signer must not be rebuilt for the user.
    expect(localStorage.getItem(METHOD_KEY)).toBeNull()
    expect(localStorage.getItem(SECRET_KEY)).toBeNull()
    expect(JSON.parse(localStorage.getItem(RETURN_KEY)!)).toEqual({
      jwt: 'admin.jwt',
      method: 'nsec',
      secret: 'nsec1admin'
    })
  })

  it('does not also open the row it sits in', async () => {
    const user = userEvent.setup()
    const onRowClick = vi.fn()
    respond('post', '/api/dev/impersonate', { token: 'impersonated.jwt' })
    renderButton(Role.ADMIN, { onRowClick })

    await user.click(screen.getByRole('button', { name: LABEL }))

    await waitFor(() => expect(location.href).toBe('/wallet'))
    expect(onRowClick).not.toHaveBeenCalled()
  })

  it('cannot be pressed twice while the session is being minted', async () => {
    const user = userEvent.setup()
    let release: () => void = () => {}
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    let requests = 0
    server.use(
      http.post('*/api/dev/impersonate', async () => {
        requests += 1
        await gate
        return HttpResponse.json({ token: 'impersonated.jwt' })
      })
    )
    renderButton(Role.ADMIN, { showLabel: true })

    const button = screen.getByRole('button', { name: LABEL })
    expect(button).toHaveTextContent('Impersonate')
    await user.click(button)

    await waitFor(() => expect(button).toHaveTextContent('Impersonating…'))
    expect(button).toBeDisabled()
    await user.click(button)
    release()

    await waitFor(() => expect(location.href).toBe('/wallet'))
    expect(requests).toBe(1)
  })

  it("keeps the admin's session and stays on the page when the server refuses", async () => {
    const user = userEvent.setup()
    respondError('post', '/api/dev/impersonate', 404, 'Not found')
    renderButton(Role.ADMIN)

    const button = screen.getByRole('button', { name: LABEL })
    await user.click(button)

    await waitFor(() =>
      expect(console.error).toHaveBeenCalledWith(
        '[dev] impersonate failed',
        expect.objectContaining({ message: 'impersonate failed (404)' })
      )
    )
    expect(button).toBeEnabled()
    expect(localStorage.getItem(JWT_KEY)).toBe('admin.jwt')
    expect(localStorage.getItem(METHOD_KEY)).toBe('nsec')
    expect(localStorage.getItem(RETURN_KEY)).toBeNull()
    expect(location.href).toBe('http://localhost:3000/admin/users')
  })

  it('asks for nothing when there is no admin token to impersonate with', async () => {
    const user = userEvent.setup()
    localStorage.removeItem(JWT_KEY)
    const seen = respond('post', '/api/dev/impersonate', {
      token: 'impersonated.jwt'
    })
    renderButton(Role.ADMIN)

    await user.click(screen.getByRole('button', { name: LABEL }))

    await waitFor(() =>
      expect(console.error).toHaveBeenCalledWith(
        '[dev] impersonate failed',
        expect.objectContaining({
          message: 'An admin session is required to impersonate'
        })
      )
    )
    expect(seen).toHaveLength(0)
    expect(localStorage.getItem(JWT_KEY)).toBeNull()
    expect(location.href).toBe('http://localhost:3000/admin/users')
  })
})
