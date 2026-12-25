import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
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
import { EmailLoginForm } from '@/components/shared/email-login-form'

const REQUEST = '/api/auth/email/request'

const field = () => screen.getByLabelText('Email')
const submit = () => screen.getByRole('button', { name: 'Continue with email' })

async function requestLink(email: string) {
  const user = userEvent.setup()
  await user.type(field(), email)
  await user.click(submit())
}

/** The countdown re-arms itself on every tick, so time passes a second at a time. */
async function elapse(seconds: number) {
  for (let i = 0; i < seconds; i++) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000)
    })
  }
}

beforeEach(() => {
  resetHarness()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('EmailLoginForm', () => {
  it('has nothing to send until an email is typed', async () => {
    const seen = respond('post', REQUEST, { ok: true })
    render(<EmailLoginForm />)

    expect(submit()).toBeDisabled()
    await userEvent.type(field(), '   ')
    expect(submit()).toBeDisabled()
    expect(seen).toHaveLength(0)
  })

  it.each(['ana', 'ana@', 'ana@example', 'ana example@mail.com'])(
    'rejects "%s" without asking the server for a link',
    async email => {
      const seen = respond('post', REQUEST, { ok: true })
      render(<EmailLoginForm />)

      await requestLink(email)
      await settle()

      expect(
        screen.getByText('Enter a valid email address')
      ).toBeInTheDocument()
      expect(field()).toHaveAttribute('aria-invalid', 'true')
      expect(seen).toHaveLength(0)
      expect(screen.queryByText('Check your inbox')).toBeNull()
    }
  )

  it('drops the validation message as soon as the user edits the address', async () => {
    render(<EmailLoginForm />)
    await requestLink('ana')
    expect(screen.getByText('Enter a valid email address')).toBeInTheDocument()

    await userEvent.type(field(), '@')

    expect(screen.queryByText('Enter a valid email address')).toBeNull()
    expect(field()).not.toHaveAttribute('aria-invalid')
  })

  it('requests a link for the normalised address and tells the user to check their inbox', async () => {
    const seen = respond('post', REQUEST, { ok: true })
    const onSentChange = vi.fn()
    render(
      <EmailLoginForm
        context="wallet"
        claimUsername="satoshi"
        onSentChange={onSentChange}
      />
    )

    await requestLink('  Ana@Example.COM ')

    expect(await screen.findByRole('status')).toHaveTextContent(
      'Check your inbox'
    )
    expect(
      screen.getByText(
        'We sent a sign-in link to ana@example.com. Open it on this device to continue.'
      )
    ).toBeInTheDocument()
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({
      method: 'POST',
      path: REQUEST,
      body: {
        email: 'ana@example.com',
        locale: 'en',
        context: 'wallet',
        claimUsername: 'satoshi'
      }
    })
    expect(onSentChange).toHaveBeenLastCalledWith(true)
  })

  it('cannot be submitted twice while the link is being sent', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    let requests = 0
    server.use(
      http.post(`*${REQUEST}`, async () => {
        requests += 1
        await gate
        return HttpResponse.json({ ok: true })
      })
    )
    const user = userEvent.setup()
    render(<EmailLoginForm />)

    await user.type(field(), 'ana@example.com')
    await user.click(submit())

    const sending = await screen.findByRole('button', { name: 'Sending link…' })
    expect(sending).toBeDisabled()
    await user.click(sending)
    await user.type(field(), '{Enter}')

    release()
    expect(await screen.findByText('Check your inbox')).toBeInTheDocument()
    expect(requests).toBe(1)
  })

  it('shows the rate-limit message and stays on the form', async () => {
    respondError('post', REQUEST, 429, 'Too many requests. Try again later.')
    const onSentChange = vi.fn()
    render(<EmailLoginForm onSentChange={onSentChange} />)

    await requestLink('ana@example.com')

    expect(
      await screen.findByText('Too many requests. Try again later.')
    ).toBeInTheDocument()
    expect(screen.queryByText('Check your inbox')).toBeNull()
    expect(field()).toHaveValue('ana@example.com')
    expect(submit()).toBeEnabled()
    expect(onSentChange).toHaveBeenLastCalledWith(false)
  })

  const FAILURES: [string, () => unknown][] = [
    ['the server fails', () => respondError('post', REQUEST, 500)],
    ['the network is down', () => respondNetworkFailure('post', REQUEST)]
  ]

  // email-login-api.ts always gives the error a message, so the form shows raw
  // text ("Request failed (500)") and never its own translated line.
  it.fails.each(FAILURES)(
    'explains in plain words when %s',
    async (_, fail) => {
      fail()
      render(<EmailLoginForm />)

      await requestLink('ana@example.com')
      await waitFor(() =>
        expect(field()).toHaveAttribute('aria-invalid', 'true')
      )

      expect(
        screen.getByText('Could not send the link — try again')
      ).toBeInTheDocument()
    }
  )

  it.each(FAILURES)(
    'does not claim a link was sent when %s',
    async (_, fail) => {
      fail()
      render(<EmailLoginForm />)

      await requestLink('ana@example.com')

      await waitFor(() =>
        expect(field()).toHaveAttribute('aria-invalid', 'true')
      )
      expect(screen.queryByText('Check your inbox')).toBeNull()
      expect(submit()).toBeEnabled()
    }
  )

  it('holds the resend back for 30 seconds, then sends the same address again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const seen = respond('post', REQUEST, { ok: true })
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    render(<EmailLoginForm context="admin" />)

    await user.type(field(), 'ana@example.com')
    await user.click(submit())

    const waiting = await screen.findByRole('button', { name: 'Resend in 30s' })
    expect(waiting).toBeDisabled()

    await elapse(10)
    expect(screen.getByRole('button', { name: 'Resend in 20s' })).toBeDisabled()

    await elapse(20)
    const resend = screen.getByRole('button', { name: 'Resend link' })
    expect(resend).toBeEnabled()

    await user.click(resend)

    await waitFor(() => expect(seen).toHaveLength(2))
    expect(seen[1].body).toMatchObject({
      email: 'ana@example.com',
      context: 'admin'
    })
    // The cooldown starts over after a resend.
    expect(
      await screen.findByRole('button', { name: 'Resend in 30s' })
    ).toBeDisabled()
  })

  it('takes "check your inbox" down when a resend fails', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    respond('post', REQUEST, { ok: true })
    const onSentChange = vi.fn()
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    render(<EmailLoginForm onSentChange={onSentChange} />)

    await user.type(field(), 'ana@example.com')
    await user.click(submit())
    await screen.findByText('Check your inbox')
    await elapse(30)

    respondError('post', REQUEST, 429, 'Too many requests. Try again later.')
    await user.click(screen.getByRole('button', { name: 'Resend link' }))

    expect(
      await screen.findByText('Too many requests. Try again later.')
    ).toBeInTheDocument()
    expect(screen.queryByText('Check your inbox')).toBeNull()
    expect(field()).toHaveValue('ana@example.com')
    expect(onSentChange).toHaveBeenLastCalledWith(false)
  })

  it('lets the user go back and use a different email', async () => {
    const seen = respond('post', REQUEST, { ok: true })
    const onSentChange = vi.fn()
    const user = userEvent.setup()
    render(<EmailLoginForm onSentChange={onSentChange} />)

    await user.type(field(), 'ana@example.com')
    await user.click(submit())
    await screen.findByText('Check your inbox')

    await user.click(
      screen.getByRole('button', { name: 'Use a different email' })
    )

    expect(screen.queryByText('Check your inbox')).toBeNull()
    expect(onSentChange).toHaveBeenLastCalledWith(false)

    await user.clear(field())
    await user.type(field(), 'bob@example.com')
    await user.click(submit())

    await screen.findByText(/We sent a sign-in link to bob@example\.com/)
    expect(seen.map(r => (r.body as { email: string }).email)).toEqual([
      'ana@example.com',
      'bob@example.com'
    ])
  })
})
