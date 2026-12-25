import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { server } from '@/tests/mocks/server'
import { respond, respondError } from '@/tests/helpers/client-hooks'

import { DevAdminLogin } from '@/components/dev-admin-login'

const JWT_KEY = 'lawallet-jwt'
const METHOD_KEY = 'lawallet-login-method'
const SECRET_KEY = 'lawallet-signer-secret'

// The component leaves the page by assigning `window.location.href`.
const location = { href: 'http://localhost:3000/' }

beforeEach(() => {
  localStorage.clear()
  location.href = 'http://localhost:3000/'
  vi.stubGlobal('location', location)
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('DevAdminLogin', () => {
  it('stores the minted admin token as the session and opens the dashboard', async () => {
    const user = userEvent.setup()
    const seen = respond('post', '/api/dev/login', { token: 'admin.jwt' })
    render(<DevAdminLogin />)

    await user.click(screen.getByRole('button', { name: 'Login as admin' }))

    await waitFor(() => expect(location.href).toBe('/admin'))
    expect(seen).toHaveLength(1)
    expect(localStorage.getItem(JWT_KEY)).toBe('admin.jwt')
  })

  it('drops the previous account’s signer so it is not rebuilt for the dev identity', async () => {
    const user = userEvent.setup()
    localStorage.setItem(JWT_KEY, 'previous.jwt')
    localStorage.setItem(METHOD_KEY, 'nsec')
    localStorage.setItem(SECRET_KEY, 'nsec1previous')
    respond('post', '/api/dev/login', { token: 'admin.jwt' })
    render(<DevAdminLogin />)

    await user.click(screen.getByRole('button', { name: 'Login as admin' }))

    await waitFor(() => expect(location.href).toBe('/admin'))
    expect(localStorage.getItem(JWT_KEY)).toBe('admin.jwt')
    expect(localStorage.getItem(METHOD_KEY)).toBeNull()
    expect(localStorage.getItem(SECRET_KEY)).toBeNull()
  })

  it('cannot be submitted twice while the login is in flight', async () => {
    const user = userEvent.setup()
    let release: () => void = () => {}
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    let requests = 0
    server.use(
      http.post('*/api/dev/login', async () => {
        requests += 1
        await gate
        return HttpResponse.json({ token: 'admin.jwt' })
      })
    )
    render(<DevAdminLogin />)

    await user.click(screen.getByRole('button', { name: 'Login as admin' }))
    const busy = await screen.findByRole('button', { name: 'Logging in…' })
    expect(busy).toBeDisabled()
    await user.click(busy)
    release()

    await waitFor(() => expect(location.href).toBe('/admin'))
    expect(requests).toBe(1)
  })

  it('leaves the session untouched and stays on the page when dev routes are off', async () => {
    const user = userEvent.setup()
    localStorage.setItem(JWT_KEY, 'previous.jwt')
    localStorage.setItem(METHOD_KEY, 'nsec')
    respondError('post', '/api/dev/login', 404, 'Not found')
    render(<DevAdminLogin />)

    await user.click(screen.getByRole('button', { name: 'Login as admin' }))

    // The button comes back, ready for another try.
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'Login as admin' })
      ).toBeEnabled()
    )
    expect(console.error).toHaveBeenCalledWith(
      '[dev] login as admin failed',
      expect.objectContaining({ message: 'dev login failed (404)' })
    )
    expect(localStorage.getItem(JWT_KEY)).toBe('previous.jwt')
    expect(localStorage.getItem(METHOD_KEY)).toBe('nsec')
    expect(location.href).toBe('http://localhost:3000/')
  })
})
