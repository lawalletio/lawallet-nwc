import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

import { EndpointError } from '@/components/admin/endpoint-error'

describe('EndpointError', () => {
  it.each([null, undefined])(
    'shows nothing when there is no error (%s)',
    error => {
      render(
        <main>
          <EndpointError error={error} onRetry={vi.fn()} />
        </main>
      )

      expect(screen.getByRole('main')).toBeEmptyDOMElement()
    }
  )

  it("shows the server's own message, so a self-hoster sees the real cause", () => {
    render(<EndpointError error={new Error('connect ECONNREFUSED 5432')} />)

    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('Service unavailable')
    expect(alert).toHaveTextContent('connect ECONNREFUSED 5432')
  })

  it('names what failed to load when told', () => {
    render(
      <EndpointError error={new Error('boom')} label="Users unavailable" />
    )

    expect(
      screen.getByRole('heading', { name: 'Users unavailable' })
    ).toBeInTheDocument()
    expect(screen.queryByText('Service unavailable')).toBeNull()
  })

  it('says the error is unknown when it carries no message', () => {
    render(<EndpointError error={new Error('')} />)

    expect(screen.getByRole('alert')).toHaveTextContent('Unknown error')
  })

  it('retries when asked', async () => {
    const user = userEvent.setup()
    const onRetry = vi.fn()
    render(<EndpointError error={new Error('boom')} onRetry={onRetry} />)

    await user.click(screen.getByRole('button', { name: 'Retry' }))

    expect(onRetry).toHaveBeenCalledOnce()
  })

  it('offers no retry when there is nothing to re-run', () => {
    render(<EndpointError error={new Error('boom')} />)

    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
  })
})
