import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor, within } from '@testing-library/react'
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
import type { DomainProbeResult } from '@/lib/domain-onboarding'

const mocks = vi.hoisted(() => ({
  logout: vi.fn(),
  replace: vi.fn(),
  search: ''
}))

vi.mock('@/components/admin/auth-context', async () => {
  const harness = await import('@/tests/helpers/client-hooks')
  return { useAuth: () => ({ ...harness.auth, logout: mocks.logout }) }
})

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mocks.replace, push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(mocks.search)
}))

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

import { InfrastructureTab } from '@/components/admin/settings/infrastructure-tab'
import { SETTING_DEBOUNCE_MS } from '@/components/admin/settings/auto-save-controls'
import { clearApiCache } from '@/lib/client/hooks/use-api'

type Patch = Record<string, string>

const ORIGIN = window.location.origin
const PROBE = '/api/settings/domain-probe'
const RESET = '*/api/dev/reset'

const check = (label: string, state: 'pass' | 'fail' = 'pass') => ({
  state,
  url: `https://lacrypta.ar/.well-known/${label}`,
  label,
  detail: state === 'pass' ? `${label} answers` : `${label} returned 404`
})

function probeResult(
  status: DomainProbeResult['status'],
  overrides: Partial<DomainProbeResult> = {}
): DomainProbeResult {
  const failing = status === 'ready' ? 'pass' : 'fail'
  const instructions = {
    kind: 'nginx' as const,
    label: 'nginx',
    title: 'nginx rewrite',
    summary: 'Proxy /.well-known to this instance.',
    snippet: 'location /.well-known/ { proxy_pass https://app.lacrypta.ar; }',
    tip: 'Reload nginx afterwards.'
  }
  return {
    domain: 'lacrypta.ar',
    endpoint: 'https://app.lacrypta.ar',
    direct: false,
    status,
    checks: {
      instance: check('instance'),
      lnurl: check('LNURL', failing),
      nip05: check('NIP-05', failing)
    },
    platform: {
      kind: 'nginx',
      label: 'nginx',
      confidence: 'high',
      evidence: []
    },
    instructions,
    instructionOptions: [instructions],
    ...overrides
  }
}

/**
 * Plays the settings API: GET answers what is stored, POST merges the patch
 * unless `refuse` names a reason.
 */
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

const UNVERIFIED = {
  domain: 'lacrypta.ar',
  endpoint: 'https://app.lacrypta.ar'
}

async function mount() {
  const user = userEvent.setup()
  render(<InfrastructureTab />)
  await screen.findByRole('heading', { name: 'Nostr relays' })
  return user
}

/** Long enough for a debounced save to have gone out, had one been queued. */
const pastDebounce = () => act(() => settle(SETTING_DEBOUNCE_MS + 150))

beforeEach(() => {
  vi.clearAllMocks()
  mocks.search = ''
  window.sessionStorage.clear()
  clearApiCache()
  resetHarness()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('InfrastructureTab — domain', () => {
  it('invites the admin to configure a domain and probes nothing while none is saved', async () => {
    serveSettings()
    const probes = respond('post', PROBE, probeResult('ready'))
    await mount()

    expect(screen.getByText('Domain is not configured')).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'Configure domain' })
    ).toBeInTheDocument()
    expect(screen.getByLabelText('Domain')).toHaveValue('')
    // Unset stays unset: where this page is served is only a suggestion.
    const endpoint = screen.getByLabelText('This instance endpoint')
    expect(endpoint).toHaveValue('')
    expect(endpoint).toHaveAttribute('placeholder', ORIGIN)
    expect(screen.getByText('username@your-domain.com')).toBeInTheDocument()
    await settle()
    expect(probes).toHaveLength(0)
  })

  it('checks a saved domain against this instance and reports it connected when discovery is ready', async () => {
    serveSettings({ ...UNVERIFIED })
    const probes = respond('post', PROBE, probeResult('ready'))
    await mount()

    expect(await screen.findByText('Domain connected')).toBeInTheDocument()
    expect(
      screen.getByText(
        'LNURL and NIP-05 discovery are verified for this domain.'
      )
    ).toBeInTheDocument()
    expect(probes).toEqual([
      {
        method: 'POST',
        path: PROBE,
        body: {
          domain: 'lacrypta.ar',
          endpoint: 'https://app.lacrypta.ar',
          apiGatewayEndpoint: ORIGIN
        },
        authorization: `Bearer ${JWT}`
      }
    ])
    // Connected: the raw fields are put away until the admin asks to change them.
    expect(screen.queryByLabelText('This instance endpoint')).toBeNull()
  })

  it('does not report a domain as connected when discovery still needs a rewrite', async () => {
    serveSettings({ ...UNVERIFIED })
    const probes = respond('post', PROBE, probeResult('rewrite-needed'))
    await mount()

    await waitFor(() => expect(probes).toHaveLength(1))
    expect(
      await screen.findByText('Domain routing needs attention')
    ).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'Fix domain' })
    ).toBeInTheDocument()
    expect(screen.queryByText('Domain connected')).toBeNull()
    expect(screen.getByLabelText('Domain')).toHaveValue('lacrypta.ar')
  })

  it('does not report a domain as connected when the check itself fails', async () => {
    serveSettings({ ...UNVERIFIED })
    const probes = respondError('post', PROBE, 502, 'DNS lookup failed')
    await mount()

    await waitFor(() => expect(probes).toHaveLength(1))
    await act(() => settle())
    expect(
      screen.getByText('Domain routing needs attention')
    ).toBeInTheDocument()
    expect(screen.queryByText('Domain connected')).toBeNull()
  })

  it('flags a malformed saved domain without probing it', async () => {
    serveSettings({
      domain: 'not a domain',
      endpoint: 'https://app.lacrypta.ar'
    })
    const probes = respond('post', PROBE, probeResult('ready'))
    await mount()

    expect(
      await screen.findByText('Domain routing needs attention')
    ).toBeInTheDocument()
    expect(screen.queryByText('Domain connected')).toBeNull()
    expect(
      screen.getByText(
        'Enter a valid domain (e.g. example.com), without the protocol.'
      )
    ).toBeInTheDocument()
    await settle()
    expect(probes).toHaveLength(0)
  })

  it('treats a domain the server already verified as connected', async () => {
    serveSettings({ ...UNVERIFIED, domain_verified: 'true' })
    respond('post', PROBE, probeResult('rewrite-needed'))
    await mount()

    expect(screen.getByText('Domain connected')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Fix domain' })).toBeNull()
  })

  it('says the instance is hosted on the domain when only that is known', async () => {
    serveSettings({ domain: 'lacrypta.ar', endpoint: 'https://lacrypta.ar' })
    respond('post', PROBE, probeResult('rewrite-needed'))
    await mount()

    expect(
      screen.getByText(
        'This instance is currently hosted on the configured domain.'
      )
    ).toBeInTheDocument()
  })

  it('requires a new verification once a connected domain is reopened for editing', async () => {
    serveSettings({ ...UNVERIFIED, domain_verified: 'true' })
    respond('post', PROBE, probeResult('ready'))
    const patches = serveSettings({ ...UNVERIFIED, domain_verified: 'true' })
    const user = await mount()

    await user.click(
      screen.getByRole('button', { name: 'Change domain connection' })
    )

    expect(screen.getByText('Domain needs verification')).toBeInTheDocument()
    expect(screen.queryByText('Domain connected')).toBeNull()
    expect(screen.getByLabelText('Domain')).toHaveValue('lacrypta.ar')
    expect(screen.getByLabelText('This instance endpoint')).toHaveValue(
      'https://app.lacrypta.ar'
    )
    await user.clear(screen.getByLabelText('Domain'))
    await user.type(screen.getByLabelText('Domain'), 'otra.ar')
    expect(screen.getByText('username@otra.ar')).toBeInTheDocument()
    // Typing alone changes nothing on the server: the wizard saves and checks.
    await pastDebounce()
    expect(patches).toHaveLength(0)

    await user.click(screen.getByRole('button', { name: 'Verify domain' }))
    const wizard = await screen.findByRole('dialog', { name: 'Domain setup' })
    expect(within(wizard).getByLabelText('Domain')).toHaveValue('otra.ar')
  })

  it('rejects a domain with a protocol and an endpoint that is not a URL, with the reason', async () => {
    serveSettings()
    const user = await mount()

    await user.type(screen.getByLabelText('Domain'), 'https://lacrypta.ar')
    await user.clear(screen.getByLabelText('This instance endpoint'))
    await user.type(
      screen.getByLabelText('This instance endpoint'),
      'http://bad host'
    )

    expect(
      screen.getByText(
        'Enter a valid domain (e.g. example.com), without the protocol.'
      )
    ).toBeInTheDocument()
    expect(
      screen.getByText('Enter a full URL or hostname (e.g. app.example.com).')
    ).toBeInTheDocument()
    expect(screen.getByLabelText('Domain')).toHaveAttribute(
      'aria-invalid',
      'true'
    )
  })

  it('accepts a bare host as the instance endpoint', async () => {
    serveSettings()
    const user = await mount()

    await user.clear(screen.getByLabelText('This instance endpoint'))
    await user.type(
      screen.getByLabelText('This instance endpoint'),
      'app.lacrypta.ar'
    )

    expect(
      screen.queryByText('Enter a full URL or hostname (e.g. app.example.com).')
    ).toBeNull()
  })

  it('saves the domain through the setup wizard with exactly the values entered, then shows it connected', async () => {
    const patches = serveSettings()
    const probes = respond('post', PROBE, probeResult('ready'))
    const user = await mount()

    await user.click(screen.getByRole('button', { name: 'Configure domain' }))
    const wizard = await screen.findByRole('dialog', { name: 'Domain setup' })
    await user.type(within(wizard).getByLabelText('Domain'), 'LaCrypta.ar')
    await user.clear(within(wizard).getByLabelText('LaWallet endpoint'))
    await user.type(
      within(wizard).getByLabelText('LaWallet endpoint'),
      'https://app.lacrypta.ar/'
    )
    await user.click(within(wizard).getByRole('button', { name: 'Verify' }))

    expect(
      await within(wizard).findByText('Domain successfully connected')
    ).toBeInTheDocument()
    expect(patches).toEqual([
      { domain: 'lacrypta.ar', endpoint: 'https://app.lacrypta.ar' }
    ])
    expect(probes[0].body).toEqual({
      domain: 'lacrypta.ar',
      endpoint: 'https://app.lacrypta.ar',
      apiGatewayEndpoint: ORIGIN
    })

    await user.click(within(wizard).getByRole('button', { name: 'Done' }))

    expect(await screen.findByText('Domain connected')).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('opens the setup wizard from a ?domainSetup=open link and drops the flag from the URL, keeping the rest', async () => {
    mocks.search = 'tab=infrastructure&domainSetup=open'
    serveSettings()
    render(<InfrastructureTab />)

    expect(
      await screen.findByRole('dialog', { name: 'Domain setup' })
    ).toBeInTheDocument()
    expect(mocks.replace).toHaveBeenCalledWith(
      '/admin/settings?tab=infrastructure',
      { scroll: false }
    )
  })

  it('drops the flag to a bare settings URL when it was the only parameter', async () => {
    mocks.search = 'domainSetup=open'
    serveSettings()
    render(<InfrastructureTab />)

    await screen.findByRole('dialog', { name: 'Domain setup' })
    expect(mocks.replace).toHaveBeenCalledWith('/admin/settings', {
      scroll: false
    })
  })

  it('says the check is taking too long instead of waiting on it forever', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    serveSettings({ ...UNVERIFIED })
    let received = 0
    let release = () => {}
    server.use(
      http.post(`*${PROBE}`, async () => {
        received += 1
        await new Promise<void>(resolve => {
          release = resolve
        })
        return HttpResponse.json(probeResult('rewrite-needed'))
      })
    )
    await mount()
    await waitFor(() => expect(received).toBe(1))
    expect(screen.queryByText('Domain connected')).toBeNull()

    await act(() => vi.advanceTimersByTimeAsync(15_000))

    expect(
      screen.getByText('Domain routing needs attention')
    ).toBeInTheDocument()
    expect(screen.queryByText('Domain connected')).toBeNull()
    release()
    await act(() => settle())
  })
})

describe('InfrastructureTab — relays and media servers', () => {
  it('lists the stored relays and saves an edited list after a pause, trimmed and without blanks', async () => {
    const patches = serveSettings({
      relays: JSON.stringify(['wss://relay.damus.io'])
    })
    const user = await mount()
    expect(screen.getByLabelText('relay 1')).toHaveValue('wss://relay.damus.io')

    await user.click(screen.getByRole('button', { name: 'Add relay' }))
    // An empty row changes nothing that is stored.
    await pastDebounce()
    expect(patches).toHaveLength(0)

    await user.type(screen.getByLabelText('relay 2'), ' wss://nos.lol ')

    await waitFor(
      () =>
        expect(patches).toEqual([
          { relays: JSON.stringify(['wss://relay.damus.io', 'wss://nos.lol']) }
        ]),
      { timeout: 3000 }
    )
    expect(await screen.findByLabelText('Saved')).toBeInTheDocument()
  })

  it('saves nothing while any relay is not a WebSocket URL, and says what is wrong', async () => {
    const patches = serveSettings({
      relays: JSON.stringify(['wss://relay.damus.io'])
    })
    const user = await mount()

    await user.click(screen.getByRole('button', { name: 'Add relay' }))
    await user.type(screen.getByLabelText('relay 2'), 'https://nos.lol')
    await pastDebounce()

    expect(
      screen.getByText(
        'Enter a WebSocket relay URL, like wss://relay.example.com.'
      )
    ).toBeInTheDocument()
    expect(screen.getByLabelText('relay 2')).toHaveAttribute(
      'aria-invalid',
      'true'
    )
    expect(patches).toHaveLength(0)
  })

  it('saves at once when a relay is removed', async () => {
    const patches = serveSettings({
      relays: JSON.stringify(['wss://relay.damus.io', 'wss://nos.lol'])
    })
    const user = await mount()

    await user.click(screen.getByRole('button', { name: 'Remove relay 1' }))

    await waitFor(() =>
      expect(patches).toEqual([{ relays: JSON.stringify(['wss://nos.lol']) }])
    )
    expect(screen.getByLabelText('relay 1')).toHaveValue('wss://nos.lol')
    // The last row cannot be removed, only emptied.
    expect(screen.queryByRole('button', { name: 'Remove relay 1' })).toBeNull()
  })

  it("shows the server's error when the relay list is refused, and no saved mark", async () => {
    serveSettings(
      { relays: JSON.stringify(['wss://relay.damus.io', 'wss://nos.lol']) },
      'At least two relays are required'
    )
    const user = await mount()

    await user.click(screen.getByRole('button', { name: 'Remove relay 2' }))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'At least two relays are required'
      )
    )
    expect(screen.queryByLabelText('Saved')).toBeNull()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('starts from the default media servers when none were ever saved, and from an empty row when the admin cleared them', async () => {
    serveSettings()
    const { unmount } = render(<InfrastructureTab />)
    await screen.findByRole('heading', { name: 'Blossom media servers' })
    expect(
      (screen.getByLabelText('server 1') as HTMLInputElement).value
    ).toMatch(/^https:\/\//)
    unmount()

    clearApiCache()
    serveSettings({ blossom_servers: '[]', relays: 'not json' })
    await mount()

    expect(screen.getByLabelText('server 1')).toHaveValue('')
    expect(screen.queryByLabelText('server 2')).toBeNull()
    // A corrupt stored list degrades to one empty row instead of breaking the page.
    expect(screen.getByLabelText('relay 1')).toHaveValue('')
  })

  it('saves the edited media servers and refuses one without http(s)', async () => {
    const patches = serveSettings({ blossom_servers: '[]' })
    const user = await mount()

    await user.type(
      screen.getByLabelText('server 1'),
      'ftp://files.example.com'
    )
    await pastDebounce()
    expect(
      screen.getByText(
        'Enter a server URL that starts with https:// or http://.'
      )
    ).toBeInTheDocument()
    expect(patches).toHaveLength(0)

    await user.clear(screen.getByLabelText('server 1'))
    await user.type(
      screen.getByLabelText('server 1'),
      'https://blossom.lacrypta.ar'
    )

    await waitFor(
      () =>
        expect(patches).toContainEqual({
          blossom_servers: JSON.stringify(['https://blossom.lacrypta.ar'])
        }),
      { timeout: 3000 }
    )
  })

  it('saves at once when a media server is removed', async () => {
    const patches = serveSettings({
      blossom_servers: JSON.stringify([
        'https://a.example.com',
        'https://b.example.com'
      ])
    })
    const user = await mount()

    await user.click(screen.getByRole('button', { name: 'Add server' }))
    expect(screen.getByLabelText('server 3')).toHaveValue('')
    await user.click(screen.getByRole('button', { name: 'Remove server 1' }))

    await waitFor(() =>
      expect(patches).toEqual([
        { blossom_servers: JSON.stringify(['https://b.example.com']) }
      ])
    )
  })
})

describe('InfrastructureTab — analytics', () => {
  it('saves the Google Tag ID the admin typed, trimmed', async () => {
    const patches = serveSettings()
    const user = await mount()

    await user.type(screen.getByLabelText('Google Tag ID'), ' G-ABC1234567 ')
    await user.tab()

    await waitFor(() => expect(patches).toEqual([{ gtag_id: 'G-ABC1234567' }]))
  })

  it('refuses a malformed tag ID with the reason and saves nothing', async () => {
    const patches = serveSettings()
    const user = await mount()

    await user.type(screen.getByLabelText('Google Tag ID'), 'analytics-123')
    await user.tab()

    expect(screen.getByText(/Enter a valid Google Tag ID/)).toBeInTheDocument()
    await settle()
    expect(patches).toHaveLength(0)
  })

  it('disables analytics by saving an empty tag ID when the stored one is cleared', async () => {
    const patches = serveSettings({ gtag_id: 'G-ABC1234567' })
    const user = await mount()
    expect(screen.getByLabelText('Google Tag ID')).toHaveValue('G-ABC1234567')

    await user.clear(screen.getByLabelText('Google Tag ID'))
    await user.tab()
    await settle(100)

    expect(patches).toEqual([{ gtag_id: '' }])
  })

  it('disables analytics by saving an empty tag ID once the field has been edited in this visit', async () => {
    const patches = serveSettings()
    const user = await mount()

    await user.type(screen.getByLabelText('Google Tag ID'), 'G-ABC1234567')
    await user.tab()
    await waitFor(() => expect(patches).toHaveLength(1))
    await user.clear(screen.getByLabelText('Google Tag ID'))
    await user.tab()

    await waitFor(() =>
      expect(patches).toEqual([{ gtag_id: 'G-ABC1234567' }, { gtag_id: '' }])
    )
  })
})

describe('InfrastructureTab — embedded sections', () => {
  it('saves an email setting through the same per-key save, never pre-filling the stored SMTP password', async () => {
    const patches = serveSettings({
      smtp_host: 'smtp.example.com',
      smtp_password_configured: 'true',
      smtp_password: 'must-not-render'
    })
    const user = await mount()

    expect(screen.getByLabelText('Password')).toHaveValue('')
    expect(screen.queryByDisplayValue('must-not-render')).toBeNull()
    await user.type(screen.getByLabelText('Username'), 'mailer')
    await user.tab()

    await waitFor(() => expect(patches).toEqual([{ smtp_username: 'mailer' }]))
  })

  it('reflects the stored silent-payments state', async () => {
    serveSettings({
      silent_payments_dns_provider: 'cloudflare_dns',
      integration_cloudflare_dns: 'true',
      silent_payments_enabled: 'true'
    })
    await mount()

    await waitFor(() =>
      expect(
        screen.getByRole('switch', { name: 'Enable silent payments' })
      ).toBeChecked()
    )
  })
})

describe('InfrastructureTab — wipe and restart (development)', () => {
  const location = { href: `${ORIGIN}/admin/settings`, origin: ORIGIN }

  beforeEach(() => {
    location.href = `${ORIGIN}/admin/settings`
    vi.stubGlobal('location', location)
  })

  async function openWipeDialog(user: ReturnType<typeof userEvent.setup>) {
    await user.click(screen.getByRole('button', { name: 'Wipe & restart' }))
    return screen.findByRole('alertdialog', { name: 'Wipe entire database?' })
  }

  it('wipes nothing until the admin confirms a dialog that names what is deleted', async () => {
    serveSettings()
    let resets = 0
    server.use(
      http.post(RESET, () => {
        resets += 1
        return HttpResponse.json({})
      })
    )
    const user = await mount()

    const dialog = await openWipeDialog(user)
    expect(dialog).toHaveTextContent(
      'This permanently deletes all users, settings, cards, addresses, and activity logs'
    )
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))

    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await settle()
    expect(resets).toBe(0)
    expect(mocks.logout).not.toHaveBeenCalled()
    expect(location.href).toBe(`${ORIGIN}/admin/settings`)
  })

  it('resets the instance once, signs the admin out and returns to the setup wizard', async () => {
    serveSettings()
    let resets = 0
    let release = () => {}
    server.use(
      http.post(RESET, async () => {
        resets += 1
        await new Promise<void>(resolve => {
          release = resolve
        })
        return HttpResponse.json({})
      })
    )
    const user = await mount()
    const dialog = await openWipeDialog(user)

    await user.dblClick(
      within(dialog).getByRole('button', { name: 'Yes, wipe everything' })
    )

    await waitFor(() => expect(resets).toBe(1))
    expect(
      within(dialog).getByRole('button', { name: 'Wiping…' })
    ).toBeDisabled()
    expect(
      within(dialog).getByRole('button', { name: 'Cancel' })
    ).toBeDisabled()
    expect(mocks.logout).not.toHaveBeenCalled()

    release()
    await waitFor(() => expect(mocks.logout).toHaveBeenCalledTimes(1))
    expect(location.href).toBe('/admin')
    expect(resets).toBe(1)
  })

  it('names the missing opt-in when the dev routes are disabled, and keeps the session', async () => {
    serveSettings()
    server.use(http.post(RESET, () => new HttpResponse(null, { status: 404 })))
    const user = await mount()
    const dialog = await openWipeDialog(user)

    await user.click(
      within(dialog).getByRole('button', { name: 'Yes, wipe everything' })
    )

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'Reset unavailable — set ENABLE_DEV_ROUTES=true to enable /api/dev/* routes'
      )
    )
    expect(mocks.logout).not.toHaveBeenCalled()
    expect(location.href).toBe(`${ORIGIN}/admin/settings`)
  })

  it('reports a failed reset with its status, keeps the session and lets the admin retry', async () => {
    serveSettings()
    server.use(http.post(RESET, () => new HttpResponse(null, { status: 500 })))
    const user = await mount()
    const dialog = await openWipeDialog(user)

    await user.click(
      within(dialog).getByRole('button', { name: 'Yes, wipe everything' })
    )

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Reset failed (HTTP 500)')
    )
    expect(mocks.logout).not.toHaveBeenCalled()
    expect(location.href).toBe(`${ORIGIN}/admin/settings`)
    expect(
      within(dialog).getByRole('button', { name: 'Yes, wipe everything' })
    ).toBeEnabled()
  })
})
