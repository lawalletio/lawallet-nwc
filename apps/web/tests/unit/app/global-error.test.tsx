import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'

const { captureException } = vi.hoisted(() => ({ captureException: vi.fn() }))
vi.mock('@sentry/nextjs', () => ({ captureException }))

import GlobalError from '@/app/global-error'

const error = new Error('root layout exploded')

// It renders its own <html>, so it takes over the document like it does in
// the browser when the root layout failed.
const renderError = (reset = vi.fn()) => {
  render(<GlobalError error={error} reset={reset} />, {
    container: document as unknown as HTMLElement,
    baseElement: document.body
  })
  return reset
}

beforeEach(() => captureException.mockClear())
afterEach(() => vi.unstubAllEnvs())

describe('global error page', () => {
  it('re-renders the app when the user asks to try again', () => {
    const reset = renderError()

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))

    expect(reset).toHaveBeenCalledOnce()
  })

  it('offers a way home as a plain link, so it works without the router', () => {
    renderError()

    expect(
      screen.getByRole('heading', { name: 'Something went wrong.' })
    ).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Go home' })).toHaveAttribute(
      'href',
      '/'
    )
  })

  it('reports the crash to Sentry when a DSN is configured', async () => {
    vi.stubEnv('NEXT_PUBLIC_SENTRY_DSN', 'https://key@sentry.example/1')
    renderError()

    await waitFor(() => expect(captureException).toHaveBeenCalledWith(error))
  })

  it('reports nothing when no DSN is configured', async () => {
    vi.stubEnv('NEXT_PUBLIC_SENTRY_DSN', '')
    renderError()

    await new Promise(resolve => setTimeout(resolve, 20))
    expect(captureException).not.toHaveBeenCalled()
  })
})
