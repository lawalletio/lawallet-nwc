import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { server } from '@/tests/mocks/server'
import {
  JWT,
  auth,
  resetHarness,
  respondError
} from '@/tests/helpers/client-hooks'

vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)

import { BullReceipt } from '@/components/admin/swaps/bull-receipt'

const RECEIPT_PATH = '*/api/wallet/swaps/:id/receipt'

/** Serves a PDF and records which receipt was asked for, and by whom. */
function servePdf(filename?: string) {
  const seen: { path: string; variant: string | null; auth: string | null }[] =
    []
  server.use(
    http.get(RECEIPT_PATH, ({ request }) => {
      const url = new URL(request.url)
      seen.push({
        path: url.pathname,
        variant: url.searchParams.get('variant'),
        auth: request.headers.get('authorization')
      })
      return new HttpResponse('%PDF-1.7', {
        headers: {
          'content-type': 'application/pdf',
          ...(filename && {
            'content-disposition': `attachment; filename="${filename}"`
          })
        }
      })
    })
  )
  return seen
}

beforeEach(() => {
  resetHarness()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('BullReceipt', () => {
  it('fetches the full receipt with the session token and offers it as a download', async () => {
    const seen = servePdf('comprobante-bull.pdf')
    render(<BullReceipt swapId="swap/1" />)

    const download = await screen.findByRole('link', { name: 'Download' })
    expect(download).toHaveAttribute('download', 'comprobante-bull.pdf')
    expect(download.getAttribute('href')).toMatch(/^blob:/)
    expect(
      screen.getByTitle('Bull Bitcoin transfer receipt')
    ).toBeInTheDocument()
    expect(
      screen.getByText(/Issued by LaWallet from the Bull Bitcoin order/)
    ).toBeInTheDocument()
    expect(seen).toEqual([
      {
        path: '/api/wallet/swaps/swap%2F1/receipt',
        variant: 'full',
        auth: `Bearer ${JWT}`
      }
    ])
  })

  it('names the file after the order when the server sends no filename', async () => {
    servePdf()
    render(<BullReceipt swapId="swap-1" preview={false} />)

    expect(
      await screen.findByRole('link', { name: 'Download' })
    ).toHaveAttribute('download', 'comprobante-swap-1.pdf')
    // No inline preview was asked for.
    expect(screen.queryByTitle('Bull Bitcoin transfer receipt')).toBeNull()
  })

  it('switches to the pesos-only receipt meant for the recipient', async () => {
    const seen = servePdf()
    render(<BullReceipt swapId="swap-1" />)
    await screen.findByRole('link', { name: 'Download' })

    fireEvent.click(screen.getByRole('radio', { name: 'Shareable' }))
    // The full receipt must not go out under the shareable label meanwhile.
    expect(screen.queryByRole('link', { name: 'Download' })).toBeNull()

    await waitFor(() =>
      expect(seen.map(r => r.variant)).toEqual(['full', 'share'])
    )
    expect(screen.getByRole('radio', { name: 'Shareable' })).toBeChecked()
    expect(
      screen.getByText(/Pesos only — no sats or Lightning details/)
    ).toBeInTheDocument()
    expect(
      await screen.findByRole('link', { name: 'Download' })
    ).toBeInTheDocument()
  })

  it('says why when the receipt cannot be generated, and offers no download', async () => {
    respondError(
      'get',
      '/api/wallet/swaps/swap-1/receipt',
      409,
      'Order not settled'
    )
    render(<BullReceipt swapId="swap-1" />)

    expect(
      await screen.findByText(
        'Couldn’t generate the receipt: Order not settled'
      )
    ).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Download' })).toBeNull()
  })

  it('reports the HTTP status when the failure carries no message', async () => {
    respondError('get', '/api/wallet/swaps/swap-1/receipt', 502)
    render(<BullReceipt swapId="swap-1" />)

    expect(
      await screen.findByText(
        'Couldn’t generate the receipt: Request failed (502)'
      )
    ).toBeInTheDocument()
  })

  it('sends no Authorization header when there is no session', async () => {
    auth.jwt = null
    const seen = servePdf()
    render(<BullReceipt swapId="swap-1" />)

    await screen.findByRole('link', { name: 'Download' })
    expect(seen[0].auth).toBeNull()
  })

  it('shares the PDF through the system sheet where the browser can share files', async () => {
    const share = vi.fn(async (_data: ShareData) => {})
    vi.stubGlobal('navigator', {
      ...navigator,
      canShare: (data: ShareData) => !!data.files?.length,
      share
    })
    servePdf('comprobante-bull.pdf')
    render(<BullReceipt swapId="swap-1" />)

    await userEvent.click(await screen.findByRole('button', { name: 'Share' }))

    const shared = share.mock.calls[0][0]
    expect(shared.title).toBe('Comprobante de transferencia')
    expect(shared.files?.[0].name).toBe('comprobante-bull.pdf')
    expect(shared.files?.[0].type).toBe('application/pdf')
  })

  it('offers no share button where files cannot be shared', async () => {
    servePdf()
    render(<BullReceipt swapId="swap-1" />)

    await screen.findByRole('link', { name: 'Download' })
    expect(screen.queryByRole('button', { name: 'Share' })).toBeNull()
  })
})
