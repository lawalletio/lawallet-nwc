import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const clearSessionCaches = vi.hoisted(() => vi.fn(async () => {}))
vi.mock('@/lib/client/cache/session-cache', () => ({ clearSessionCaches }))

import { DevImpersonationControl } from '@/components/dev-impersonation-control'

const JWT_KEY = 'lawallet-jwt'
const METHOD_KEY = 'lawallet-login-method'
const SECRET_KEY = 'lawallet-signer-secret'
const RETURN_KEY = 'lawallet-impersonator-return'

// The component leaves the page by assigning `window.location.href`.
const location = { href: 'http://localhost:3000/wallet' }

beforeEach(() => {
  localStorage.clear()
  clearSessionCaches.mockClear()
  location.href = 'http://localhost:3000/wallet'
  vi.stubGlobal('location', location)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('DevImpersonationControl', () => {
  it('is not shown in a normal session', () => {
    localStorage.setItem(JWT_KEY, 'admin.jwt')
    render(
      <main>
        <DevImpersonationControl />
      </main>
    )

    expect(screen.getByRole('main')).toBeEmptyDOMElement()
  })

  it('gives the admin their own session back and returns to the users table', async () => {
    const user = userEvent.setup()
    localStorage.setItem(JWT_KEY, 'impersonated.jwt')
    localStorage.setItem(
      RETURN_KEY,
      JSON.stringify({
        jwt: 'admin.jwt',
        method: 'nsec',
        secret: 'nsec1admin'
      })
    )
    render(<DevImpersonationControl />)

    expect(screen.getByText('Impersonating')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Stop' }))

    await waitFor(() => expect(location.href).toBe('/admin/users'))
    expect(localStorage.getItem(JWT_KEY)).toBe('admin.jwt')
    expect(localStorage.getItem(METHOD_KEY)).toBe('nsec')
    expect(localStorage.getItem(SECRET_KEY)).toBe('nsec1admin')
    expect(localStorage.getItem(RETURN_KEY)).toBeNull()
    // The impersonated account's cached data must not follow the admin back.
    expect(clearSessionCaches).toHaveBeenCalledOnce()
  })

  it('ends the impersonated session even when the stashed one is unreadable', async () => {
    const user = userEvent.setup()
    localStorage.setItem(JWT_KEY, 'impersonated.jwt')
    localStorage.setItem(RETURN_KEY, '{not json')
    render(<DevImpersonationControl />)

    await user.click(screen.getByRole('button', { name: 'Stop' }))

    await waitFor(() => expect(location.href).toBe('/admin/users'))
    expect(localStorage.getItem(JWT_KEY)).toBeNull()
    expect(localStorage.getItem(RETURN_KEY)).toBeNull()
  })
})
