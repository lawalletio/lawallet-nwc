import { afterEach, describe, expect, it } from 'vitest'
import { act, render, screen } from '@testing-library/react'
import { renderToString } from 'react-dom/server'
import { OfflineBadge } from '@/components/wallet/shared/offline-badge'
import { reportApiReachable } from '@/lib/client/api-reachability'

afterEach(() => {
  reportApiReachable(true)
})

describe('OfflineBadge', () => {
  it('shows nothing while the API answers, but keeps the live region for screen readers', () => {
    reportApiReachable(true)
    render(<OfflineBadge />)

    expect(screen.getByRole('status')).toBeEmptyDOMElement()
  })

  it('announces offline mode when the API stops answering and clears it when it answers again', () => {
    render(<OfflineBadge />)

    act(() => reportApiReachable(false))
    expect(screen.getByRole('status')).toHaveTextContent('Offline mode')

    act(() => reportApiReachable(true))
    expect(screen.getByRole('status')).toBeEmptyDOMElement()
  })

  it('goes to offline mode at once when the browser reports the connection dropped', () => {
    render(<OfflineBadge />)

    act(() => {
      window.dispatchEvent(new Event('offline'))
    })

    expect(screen.getByRole('status')).toHaveTextContent('Offline mode')
  })

  it('never bakes offline mode into server-rendered HTML', () => {
    reportApiReachable(false)

    expect(renderToString(<OfflineBadge />)).not.toContain('Offline mode')
  })

  it('shows offline mode from the start when the wallet opens without a connection', () => {
    reportApiReachable(false)
    render(<OfflineBadge />)

    expect(screen.getByRole('status')).toHaveTextContent('Offline mode')
  })
})
