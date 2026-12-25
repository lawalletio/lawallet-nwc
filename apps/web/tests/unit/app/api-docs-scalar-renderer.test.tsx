import { describe, it, expect, afterEach } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { HttpResponse } from 'msw'
import { captureRequests } from '@/tests/helpers/api-docs'
import { settle } from '@/tests/helpers/client-hooks'
import { ApiDocsClient } from '@/app/api-docs/api-docs-client'

// The page against the REAL Scalar renderer, which happy-dom can run. It is
// slow to mount, so only what depends on Scalar's own behaviour and markup
// lives here: its error state, and the DOM the page hooks its labels into.
// Everything else is in api-docs-client.test.tsx against a stand-in.
const ORIGIN = 'http://localhost:3000'
const SLOW = { timeout: 15_000 }

const SPEC = {
  openapi: '3.1.0',
  info: { title: 'Test API', version: '1' },
  servers: [{ url: ORIGIN }],
  paths: {
    '/api/lightning-addresses': {
      post: {
        tags: ['Lightning Addresses'],
        summary: 'Create address',
        'x-required-role': 'ADMIN',
        security: [{ NIP98: [] }, { BearerJWT: [] }],
        requestBody: {
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: { username: { type: 'string' } }
              }
            }
          }
        },
        responses: { '200': { description: 'ok' } }
      }
    }
  },
  components: {
    securitySchemes: {
      NIP98: { type: 'apiKey', in: 'header', name: 'Authorization' },
      BearerJWT: { type: 'http', scheme: 'bearer' }
    }
  }
}

afterEach(() => {
  window.location.hash = ''
})

describe('ApiDocsClient with the real Scalar renderer', () => {
  it('shows an error, not an empty page, when the OpenAPI document cannot be loaded', async () => {
    const seen = captureRequests(() =>
      HttpResponse.json({ error: { message: 'boom' } }, { status: 500 })
    )

    render(<ApiDocsClient />)

    expect(
      await screen.findByText(/Document .* could not be loaded/, {}, SLOW)
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: ORIGIN })).toBeInTheDocument()
    // Nothing but the docs host was asked for the document.
    expect(new Set(seen.map(r => `${r.method} ${r.url}`))).toEqual(
      new Set([`GET ${ORIGIN}/api/openapi.json`])
    )
  }, 30_000)

  it('labels a real operation panel with its role and opens the signer from it', async () => {
    const user = userEvent.setup()
    captureRequests(() => HttpResponse.json(SPEC))
    render(<ApiDocsClient />)

    // Scalar renders a panel when it scrolls into view; following its sidebar
    // link does the same.
    await user.click(
      await screen.findByRole('link', { name: /Create address/ }, SLOW)
    )

    // The chip of the panel's heading: the sidebar may carry one of its own.
    await waitFor(() => {
      const chip = screen
        .getAllByTitle('Requires ADMIN role')
        .find(element => element.closest('h3'))
      expect(chip).toHaveTextContent('ADMIN')
      expect(chip!.closest('h3')).toHaveTextContent('Create address')
    }, SLOW)
    await user.click(
      await screen.findByRole('button', { name: 'Sign with NIP-07' }, SLOW)
    )

    const dialog = screen.getByRole('dialog', { name: 'Sign with NIP-07' })
    expect(within(dialog).getByText('POST')).toBeInTheDocument()
    expect(
      within(dialog).getByText('/api/lightning-addresses')
    ).toBeInTheDocument()
    expect(
      JSON.parse(
        (within(dialog).getByRole('textbox') as HTMLTextAreaElement).value
      )
    ).toEqual({ username: '' })
  }, 30_000)

  // Correct: the sidebar entry of an operation carries its role chip. Scalar
  // 1.80 renders that entry as a link, the page looks for a button.
  it.fails(
    'shows the required role next to the operation in Scalar’s sidebar',
    async () => {
      captureRequests(() => HttpResponse.json(SPEC))
      render(<ApiDocsClient />)
      const entry = await screen
        .findByRole('link', { name: /Create address/ }, SLOW)
        .catch(() => null)
      // A sidebar that never rendered is a broken test, not this bug.
      if (!entry) return
      await settle(200)

      expect(within(entry).getByTitle('Requires ADMIN role')).toHaveTextContent(
        'ADMIN'
      )
    },
    30_000
  )
})
