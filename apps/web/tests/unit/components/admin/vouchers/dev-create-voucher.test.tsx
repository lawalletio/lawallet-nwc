import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { server } from '@/tests/mocks/server'
import {
  resetHarness,
  respond,
  respondError,
  respondNetworkFailure,
  settle
} from '@/tests/helpers/client-hooks'

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

import { DevCreateVoucher } from '@/components/admin/vouchers/dev-create-voucher'

const PATH = '/api/dev/vouchers'

beforeEach(() => {
  resetHarness()
  window.localStorage.clear()
  toast.success.mockReset()
  toast.error.mockReset()
})

describe('DevCreateVoucher', () => {
  it('mints a test voucher with the stored session and tells the page to reload', async () => {
    const user = userEvent.setup()
    window.localStorage.setItem('lawallet-jwt', 'stored.jwt')
    const posts = respond('post', PATH, { name: 'Test coupon #7' })
    const onCreated = vi.fn()
    render(<DevCreateVoucher onCreated={onCreated} />)

    await user.click(screen.getByRole('button', { name: 'Add test voucher' }))

    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1))
    expect(posts).toHaveLength(1)
    expect(posts[0].authorization).toBe('Bearer stored.jwt')
    expect(toast.success).toHaveBeenCalledWith('Added “Test coupon #7”')
  })

  it('sends no credentials when nobody is signed in', async () => {
    const user = userEvent.setup()
    const posts = respond('post', PATH, { name: 'Anon coupon' })
    render(<DevCreateVoucher />)

    await user.click(screen.getByRole('button', { name: 'Add test voucher' }))

    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    expect(posts[0].authorization).toBeNull()
  })

  it('reports the status when the dev endpoint is switched off', async () => {
    const user = userEvent.setup()
    respondError('post', PATH, 404)
    const onCreated = vi.fn()
    render(<DevCreateVoucher onCreated={onCreated} />)

    await user.click(screen.getByRole('button', { name: 'Add test voucher' }))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Failed to create voucher (404)')
    )
    expect(onCreated).not.toHaveBeenCalled()
    expect(
      screen.getByRole('button', { name: 'Add test voucher' })
    ).toBeEnabled()
  })

  it('reports a request that never reached the server', async () => {
    const user = userEvent.setup()
    respondNetworkFailure('post', PATH)
    render(<DevCreateVoucher />)

    await user.click(screen.getByRole('button', { name: 'Add test voucher' }))

    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('is disabled while a voucher is being minted', async () => {
    const user = userEvent.setup()
    let release: () => void = () => {}
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    let received = 0
    server.use(
      http.post(`*${PATH}`, async () => {
        received += 1
        await gate
        return HttpResponse.json({ name: 'Slow coupon' })
      })
    )
    render(<DevCreateVoucher />)

    const button = screen.getByRole('button', { name: 'Add test voucher' })
    await user.click(button)

    await waitFor(() => expect(button).toBeDisabled())
    await user.click(button)
    await settle()
    expect(received).toBe(1)

    release()
    await waitFor(() => expect(button).toBeEnabled())
  })
})
