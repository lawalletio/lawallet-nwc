import { Suspense } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http } from 'msw'
import { server } from '@/tests/mocks/server'
import { respondError, respond } from '@/tests/helpers/client-hooks'
import { resetPage } from '@/tests/helpers/admin-page'
import { createParamsPromise } from '@/tests/helpers/route-helpers'

vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/admin-page')).authContextMock()
)

// The registry of plugin UIs compiled into this build.
vi.mock('@/plugins/client', () => ({
  getPluginClient: (id: string) =>
    ({
      badges: { id: 'badges', Page: () => <h1>Badges plugin page</h1> },
      headless: { id: 'headless' }
    })[id]
}))

import PluginPage from '@/app/admin/plugins/[plugin]/page'
import { clearApiCache } from '@/lib/client/hooks/use-api'

const PLUGINS = '/api/plugins'

const row = (id: string, enabled: boolean) => ({
  id,
  name: id,
  version: '1.0.0',
  enabled
})

async function renderPage(plugin: string) {
  await act(async () => {
    render(
      <Suspense fallback={null}>
        <PluginPage {...createParamsPromise({ plugin })} />
      </Suspense>
    )
  })
}

beforeEach(() => {
  clearApiCache()
  resetPage()
})

describe('/admin/plugins/[plugin]', () => {
  it('waits for the plugin list before showing the page or refusing it', async () => {
    let release = () => {}
    server.use(
      http.get(
        `*${PLUGINS}`,
        () =>
          new Promise<Response>(resolve => {
            release = () => resolve(Response.json({ plugins: [] }))
          })
      )
    )
    await renderPage('badges')

    expect(screen.getByRole('status')).toHaveTextContent('Loading…')
    expect(screen.queryByText('Badges plugin page')).toBeNull()
    expect(screen.queryByText(/is not enabled/)).toBeNull()
    await act(async () => release())
  })

  it("renders an enabled plugin's page", async () => {
    respond('get', PLUGINS, { plugins: [row('badges', true)] })
    await renderPage('badges')

    expect(
      await screen.findByRole('heading', { name: 'Badges plugin page' })
    ).toBeInTheDocument()
  })

  it('shows an error with a retry when the plugins fail to load, not "not enabled"', async () => {
    respondError('get', PLUGINS, 500, 'database unavailable')
    await renderPage('badges')

    expect(await screen.findByText('database unavailable')).toBeInTheDocument()
    expect(screen.queryByText(/is not enabled/)).toBeNull()

    respond('get', PLUGINS, { plugins: [row('badges', true)] })
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(
      await screen.findByRole('heading', { name: 'Badges plugin page' })
    ).toBeInTheDocument()
  })

  it('does not run the page of a plugin an admin has disabled', async () => {
    respond('get', PLUGINS, { plugins: [row('badges', false)] })
    await renderPage('badges')

    expect(
      await screen.findByText('Plugin “badges” is not enabled.')
    ).toBeInTheDocument()
    expect(screen.queryByText('Badges plugin page')).toBeNull()
  })

  it('says a plugin id nobody registered is not enabled', async () => {
    respond('get', PLUGINS, { plugins: [row('badges', true)] })
    await renderPage('ghost')

    expect(
      await screen.findByText('Plugin “ghost” is not enabled.')
    ).toBeInTheDocument()
  })

  it('says an enabled plugin that ships no page is not enabled', async () => {
    respond('get', PLUGINS, { plugins: [row('headless', true)] })
    await renderPage('headless')

    expect(
      await screen.findByText('Plugin “headless” is not enabled.')
    ).toBeInTheDocument()
  })
})
