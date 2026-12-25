// Network-level behaviour of the listener settings: what is actually sent to
// POST /api/settings and what the admin sees when the server refuses it. The
// rendering cases (env guidance, deploy guide, probe details) live in
// tests/unit/components/admin/nwc-services-tab.test.tsx.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { server } from '@/tests/mocks/server'
import {
  JWT,
  resetHarness,
  respond,
  respondError,
  settle
} from '@/tests/helpers/client-hooks'

vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

import { NwcServicesTab } from '@/components/admin/settings/nwc-services-tab'
import { clearApiCache } from '@/lib/client/hooks/use-api'

type Patch = Record<string, string>

const PROBE = '/api/settings/listener-probe'
const URL_SAVED = 'https://listener.lacrypta.ar'
const STORED_SECRET = 'stored-secret-that-must-never-reach-the-browser'
const NEW_SECRET = 'n3w-shared-secret-with-32-chars!!'

/** A listener that is set up and running. */
const CONFIGURED: Patch = {
  listener_enabled: 'true',
  listener_url: URL_SAVED,
  listener_secret_configured: 'true',
  listener_url_effective: URL_SAVED
}

function serveSettings(stored: Patch = {}, refuse?: string) {
  const patches: Patch[] = []
  server.use(
    http.get('*/api/settings', () => HttpResponse.json(stored)),
    http.post('*/api/settings', async ({ request }) => {
      const patch = (await request.json()) as Patch
      patches.push(patch)
      if (refuse) {
        return HttpResponse.json(
          { error: { message: refuse, code: 'VALIDATION_ERROR' } },
          { status: 400 }
        )
      }
      Object.assign(stored, patch)
      return HttpResponse.json({})
    })
  )
  return patches
}

async function mount() {
  const user = userEvent.setup()
  render(<NwcServicesTab />)
  await screen.findByText('Enable listener integration')
  return user
}

/** The enable row carries no label wiring: find the switch beside its title. */
function enableSwitch() {
  let node = screen.getByText('Enable listener integration').parentElement
  while (node && !within(node).queryByRole('switch')) node = node.parentElement
  return within(node!).getByRole('switch')
}

const url = () => screen.getByLabelText(/^Listener URL/)
const secret = () => screen.getByLabelText(/^Shared secret/)
const testConnection = () =>
  screen.getByRole('button', { name: 'Test connection' })

beforeEach(() => {
  vi.clearAllMocks()
  clearApiCache()
  resetHarness()
  // The proxy section below the listener loads its own configuration.
  respond('get', '/api/settings/lud16-proxy', {
    enabled: false,
    feeBps: 0,
    walletId: null,
    hasNwc: false,
    hasReceiptNsec: false,
    receiptPubkey: null,
    vaultConfigured: true,
    listenerEnabled: true,
    outstandingPayments: 0,
    capabilities: null,
    balanceMsats: null,
    lastProbeAt: null,
    lastProbeError: null,
    lastListenerSeenAt: null,
    lastCronAt: null
  })
  respond('get', '/api/settings/lud16-proxy/payments', { payments: [] })
})

describe('NwcServicesTab — saving', () => {
  it('turns the listener off with the saved URL and without resending or wiping the secret', async () => {
    const patches = serveSettings({ ...CONFIGURED })
    const user = await mount()
    expect(enableSwitch()).toBeChecked()

    await user.click(enableSwitch())

    await waitFor(() =>
      expect(patches).toEqual([
        { listener_enabled: 'false', listener_url: URL_SAVED }
      ])
    )
    expect(enableSwitch()).not.toBeChecked()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('turns a configured listener on', async () => {
    const patches = serveSettings({ ...CONFIGURED, listener_enabled: 'false' })
    const user = await mount()

    await user.click(enableSwitch())

    await waitFor(() =>
      expect(patches).toEqual([
        { listener_enabled: 'true', listener_url: URL_SAVED }
      ])
    )
    expect(enableSwitch()).toBeChecked()
  })

  it("puts the switch back and shows the server's error when the change is refused", async () => {
    const patches = serveSettings(
      { ...CONFIGURED },
      'Listener is in use by the LUD-16 proxy'
    )
    const user = await mount()

    await user.click(enableSwitch())

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'Listener is in use by the LUD-16 proxy'
      )
    )
    expect(patches).toHaveLength(1)
    await waitFor(() => expect(enableSwitch()).toBeChecked())
    expect(enableSwitch()).toBeEnabled()
  })

  it('never fills the secret field from the server answer, and keeps it masked until asked', async () => {
    serveSettings({ ...CONFIGURED, listener_auth_secret: STORED_SECRET })
    const user = await mount()

    expect(secret()).toHaveValue('')
    expect(secret()).toHaveAttribute('type', 'password')
    expect(screen.queryByDisplayValue(STORED_SECRET)).toBeNull()
    expect(screen.queryByText(STORED_SECRET)).toBeNull()

    await user.click(screen.getByRole('button', { name: 'Show secret' }))
    expect(secret()).toHaveAttribute('type', 'text')
    // Revealing shows what was typed here, which is nothing.
    expect(secret()).toHaveValue('')

    await user.click(screen.getByRole('button', { name: 'Hide secret' }))
    expect(secret()).toHaveAttribute('type', 'password')
  })

  it('saves the new secret exactly as typed, together with the URL and the enabled state', async () => {
    const patches = serveSettings({ ...CONFIGURED })
    const user = await mount()

    await user.type(secret(), NEW_SECRET)

    await waitFor(() =>
      expect(patches).toEqual([
        {
          listener_enabled: 'true',
          listener_url: URL_SAVED,
          listener_auth_secret: NEW_SECRET
        }
      ])
    )
  })

  it('says a secret shorter than 32 characters is too short and does not save it', async () => {
    const patches = serveSettings({ ...CONFIGURED })
    const user = await mount()

    await user.type(secret(), 'too-short')

    expect(
      screen.getByText('Must be at least 32 characters.')
    ).toBeInTheDocument()
    expect(secret()).toHaveAttribute('aria-invalid', 'true')
    expect(testConnection()).toBeDisabled()
    await settle(500)
    expect(patches).toHaveLength(0)
  })

  it('rejects a URL that is not http(s) without saving it', async () => {
    const patches = serveSettings({ ...CONFIGURED })
    const user = await mount()

    await user.clear(url())
    await user.type(url(), 'ftp://listener.lacrypta.ar')
    await user.tab()

    expect(
      screen.getByText(
        'Enter a full http(s) URL, e.g. https://listener.example.com'
      )
    ).toBeInTheDocument()
    expect(testConnection()).toBeDisabled()
    await settle(500)
    expect(patches).toHaveLength(0)
  })

  it('saves the listener URL the admin entered, trimmed', async () => {
    const patches = serveSettings({ ...CONFIGURED })
    const user = await mount()

    await user.clear(url())
    await user.type(url(), ' https://nwc.lacrypta.ar ')
    await user.tab()

    await waitFor(() =>
      expect(patches).toEqual([
        { listener_enabled: 'true', listener_url: 'https://nwc.lacrypta.ar' }
      ])
    )
  })

  it('keeps the listener off on the server while only the URL is known, whatever the switch shows', async () => {
    const patches = serveSettings({})
    const user = await mount()

    await user.click(enableSwitch())
    await user.type(url(), URL_SAVED)
    await user.tab()

    await waitFor(() =>
      expect(patches).toEqual([
        { listener_enabled: 'false', listener_url: URL_SAVED }
      ])
    )
  })
})

describe('NwcServicesTab — test connection', () => {
  const up = (overrides: object = {}) => ({
    ok: true,
    uptimeSeconds: 45,
    connections: 2,
    relays: 3,
    ...overrides
  })

  it('has nothing to test until a listener URL is known', async () => {
    serveSettings({})
    await mount()

    expect(testConnection()).toBeDisabled()
  })

  it('tests the saved URL with the stored secret, sending no secret from the browser', async () => {
    serveSettings({ ...CONFIGURED })
    const probes = respond('post', PROBE, up())
    const user = await mount()

    await user.click(testConnection())

    expect(await screen.findByText('Listener reachable')).toBeInTheDocument()
    expect(probes).toEqual([
      {
        method: 'POST',
        path: PROBE,
        body: { url: URL_SAVED },
        authorization: `Bearer ${JWT}`
      }
    ])
  })

  it('tests with the secret being typed, so a new secret can be checked before relying on it', async () => {
    serveSettings({ ...CONFIGURED })
    const probes = respond('post', PROBE, up())
    const user = await mount()
    await user.type(secret(), NEW_SECRET)

    await user.click(testConnection())

    await screen.findByText('Listener reachable')
    expect(probes[0].body).toEqual({ url: URL_SAVED, secret: NEW_SECRET })
  })

  it.each([
    [45, 'Up 45s'],
    [300, 'Up 5m'],
    [7500, 'Up 2h 5m'],
    [273_600, 'Up 3d 4h']
  ])('reports a listener up for %i seconds as "%s"', async (seconds, text) => {
    serveSettings({ ...CONFIGURED })
    respond('post', PROBE, up({ uptimeSeconds: seconds }))
    const user = await mount()

    await user.click(testConnection())

    expect(
      await screen.findByText(new RegExp(`^${text} ·`))
    ).toBeInTheDocument()
  })

  it('counts a single connection and relay in the singular', async () => {
    serveSettings({ ...CONFIGURED })
    respond('post', PROBE, up({ connections: 1, relays: 1 }))
    const user = await mount()

    await user.click(testConnection())

    expect(
      await screen.findByText(/1 NWC connection · 1 relay ·/)
    ).toBeInTheDocument()
  })

  it("shows the listener's own reason when it answers but refuses", async () => {
    serveSettings({ ...CONFIGURED })
    respond('post', PROBE, { ok: false, error: 'Listener rejected the secret' })
    const user = await mount()

    await user.click(testConnection())

    expect(
      await screen.findByText('Listener rejected the secret')
    ).toBeInTheDocument()
    expect(screen.queryByText('Listener reachable')).toBeNull()
  })

  it("shows the server's error when the test itself fails, and does not call the listener reachable", async () => {
    serveSettings({ ...CONFIGURED })
    respondError('post', PROBE, 502, 'Could not reach the listener host')
    const user = await mount()

    await user.click(testConnection())

    expect(
      await screen.findByText('Could not reach the listener host')
    ).toBeInTheDocument()
    expect(screen.queryByText('Listener reachable')).toBeNull()
    expect(testConnection()).toBeEnabled()
  })

  it('runs one test at a time', async () => {
    serveSettings({ ...CONFIGURED })
    let received = 0
    let release = () => {}
    server.use(
      http.post(`*${PROBE}`, async () => {
        received += 1
        await new Promise<void>(resolve => {
          release = resolve
        })
        return HttpResponse.json(up())
      })
    )
    const user = await mount()

    await user.dblClick(testConnection())

    await waitFor(() => expect(received).toBe(1))
    expect(screen.getByRole('button', { name: /Testing/ })).toBeDisabled()
    release()
    await screen.findByText('Listener reachable')
    expect(received).toBe(1)
  })
})
