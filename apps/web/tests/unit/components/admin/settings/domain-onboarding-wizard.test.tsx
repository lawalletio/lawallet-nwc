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
import type {
  DomainProbeResult,
  InstructionProfile
} from '@/lib/domain-onboarding'

vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

import { DomainOnboardingWizard } from '@/components/admin/settings/domain-onboarding-wizard'
import { clearApiCache } from '@/lib/client/hooks/use-api'

const PROBE = '/api/settings/domain-probe'
const ORIGIN = 'https://app.lacrypta.ar'
const ACTIVE_KEY = 'lawallet-domain-wizard-active-probe'
const RESULT_KEY = 'lawallet-domain-wizard-active-probe-result'

const NGINX: InstructionProfile = {
  kind: 'nginx',
  label: 'nginx',
  title: 'nginx rewrite',
  summary: 'Proxy /.well-known to this instance.',
  snippet: 'location /.well-known/ { proxy_pass https://app.lacrypta.ar; }',
  tip: 'Reload nginx afterwards.'
}
const CADDY: InstructionProfile = {
  kind: 'caddy',
  label: 'Caddy',
  title: 'Caddy rewrite',
  summary: 'Reverse-proxy /.well-known.',
  snippet: 'reverse_proxy /.well-known/* app.lacrypta.ar',
  tip: 'Caddy reloads on save.'
}

const check = (label: string, state: 'pass' | 'fail') => ({
  state,
  url: `https://lacrypta.ar/.well-known/${label}`,
  label,
  detail: state === 'pass' ? `${label} answers` : `${label} returned 404`
})

function probeResult(
  status: DomainProbeResult['status'],
  overrides: Partial<DomainProbeResult> = {}
): DomainProbeResult {
  const state = status === 'ready' ? 'pass' : 'fail'
  return {
    domain: 'lacrypta.ar',
    endpoint: ORIGIN,
    direct: false,
    status,
    checks: {
      instance: check('instance', 'pass'),
      lnurl: check('LNURL', state),
      nip05: check('NIP-05', state)
    },
    platform: {
      kind: 'nginx',
      label: 'nginx',
      confidence: 'high',
      evidence: []
    },
    instructions: NGINX,
    instructionOptions: [NGINX, CADDY],
    ...overrides
  }
}

type Props = React.ComponentProps<typeof DomainOnboardingWizard>

function mount(props: Partial<Props> = {}) {
  const handlers = {
    onOpenChange: vi.fn(),
    onConfigured: vi.fn(),
    updateSettings: vi.fn(async (_data: Record<string, string>) => {})
  }
  const all: Props = {
    open: true,
    initialDomain: '',
    initialEndpoint: '',
    currentOrigin: ORIGIN,
    ...handlers,
    ...props
  }
  const view = render(<DomainOnboardingWizard {...all} />)
  return {
    ...handlers,
    user: userEvent.setup(),
    rerender: (next: Partial<Props>) =>
      view.rerender(<DomainOnboardingWizard {...all} {...next} />)
  }
}

const domain = () => screen.getByLabelText('Domain')
const endpoint = () => screen.getByLabelText('LaWallet endpoint')
const verify = () => screen.getByRole('button', { name: 'Verify' })
const heading = (name: string) => screen.findByRole('heading', { name })

/** A probe the test answers by hand. */
function heldProbe(answer: () => DomainProbeResult) {
  const state = { received: 0, release: () => {} }
  server.use(
    http.post(`*${PROBE}`, async () => {
      state.received += 1
      await new Promise<void>(resolve => {
        state.release = resolve
      })
      return HttpResponse.json(answer())
    })
  )
  return state
}

beforeEach(() => {
  vi.clearAllMocks()
  window.sessionStorage.clear()
  clearApiCache()
  resetHarness()
})

describe('DomainOnboardingWizard — saving the domain', () => {
  it('renders nothing while closed', () => {
    mount({ open: false })

    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('has nothing to verify until a valid domain is entered, and says what is wrong with an invalid one', async () => {
    const { user, updateSettings } = mount()

    expect(verify()).toBeDisabled()
    await user.type(domain(), 'https://lacrypta.ar')

    expect(
      screen.getByText(
        'Enter a valid domain (e.g. example.com), without the protocol.'
      )
    ).toBeInTheDocument()
    expect(domain()).toHaveAttribute('aria-invalid', 'true')
    expect(verify()).toBeDisabled()
    expect(updateSettings).not.toHaveBeenCalled()
  })

  it('suggests hosting on a subdomain of the domain being typed', async () => {
    const { user } = mount()

    expect(screen.getByText('lawallet.example.com')).toBeInTheDocument()
    await user.type(domain(), 'lacrypta.ar')

    expect(screen.getByText('lawallet.lacrypta.ar')).toBeInTheDocument()
  })

  it('saves the domain and endpoint the admin entered, normalised, then checks exactly those', async () => {
    const probes = respond('post', PROBE, probeResult('ready'))
    const { user, updateSettings, onConfigured } = mount()

    await user.type(domain(), ' LaCrypta.ar ')
    await user.type(endpoint(), 'HTTPS://App.LaCrypta.ar//')
    await user.click(verify())

    await heading('Domain successfully connected')
    const saved = { domain: 'lacrypta.ar', endpoint: 'https://app.lacrypta.ar' }
    expect(updateSettings).toHaveBeenCalledTimes(1)
    expect(updateSettings).toHaveBeenCalledWith(saved)
    expect(onConfigured).toHaveBeenCalledWith(saved)
    expect(toast.success).toHaveBeenCalledWith('Domain saved')
    expect(probes).toEqual([
      {
        method: 'POST',
        path: PROBE,
        body: { ...saved, apiGatewayEndpoint: ORIGIN },
        authorization: `Bearer ${JWT}`
      }
    ])
  })

  it('defaults a blank endpoint to the domain itself, the same value the server would store', async () => {
    respond('post', PROBE, probeResult('ready'))
    const { user, updateSettings } = mount()

    await user.type(domain(), 'lacrypta.ar')
    await user.click(verify())

    await waitFor(() =>
      expect(updateSettings).toHaveBeenCalledWith({
        domain: 'lacrypta.ar',
        endpoint: 'https://lacrypta.ar'
      })
    )
  })

  it("shows the server's error when the domain cannot be saved, checks nothing and returns to the form", async () => {
    const probes = respond('post', PROBE, probeResult('ready'))
    const { user, updateSettings, onConfigured } = mount()
    updateSettings.mockRejectedValueOnce(
      new Error('Domain is already used by another instance')
    )

    await user.type(domain(), 'lacrypta.ar')
    await user.click(verify())

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'Domain is already used by another instance'
      )
    )
    expect(toast.success).not.toHaveBeenCalled()
    expect(onConfigured).not.toHaveBeenCalled()
    expect(domain()).toHaveValue('lacrypta.ar')
    await waitFor(() => expect(verify()).toBeEnabled())
    await settle()
    expect(probes).toHaveLength(0)
    // Nothing is left behind to resume on the next open.
    expect(window.sessionStorage.getItem(ACTIVE_KEY)).toBeNull()
  })

  it('saves once and shows progress while the save and the check are running', async () => {
    const probe = heldProbe(() => probeResult('ready'))
    let finishSave = () => {}
    const { user, updateSettings, onOpenChange } = mount()
    updateSettings.mockImplementation(
      () => new Promise<void>(resolve => (finishSave = resolve))
    )
    await user.type(domain(), 'lacrypta.ar')

    await user.dblClick(verify())

    await heading('Saving domain')
    expect(updateSettings).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('button', { name: 'Verify' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Re-check' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Done' })).toBeDisabled()
    // Leaving now would abandon a half-saved domain.
    await user.keyboard('{Escape}')
    expect(onOpenChange).not.toHaveBeenCalled()

    finishSave()
    await heading('Checking routes')
    await waitFor(() => expect(probe.received).toBe(1))
    expect(screen.getByRole('button', { name: 'Done' })).toBeDisabled()

    probe.release()
    await heading('Domain successfully connected')
    expect(probe.received).toBe(1)
    expect(updateSettings).toHaveBeenCalledTimes(1)
  })
})

describe('DomainOnboardingWizard — check results', () => {
  async function verifyWith(result: DomainProbeResult) {
    respond('post', PROBE, result)
    const mounted = mount({ initialDomain: 'lacrypta.ar' })
    await mounted.user.click(verify())
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Done' })).toBeEnabled()
    )
    return mounted
  }

  it('confirms a connected domain with what was verified, and closes on Done', async () => {
    const { user, onOpenChange } = await verifyWith(probeResult('ready'))

    await heading('Domain successfully connected')
    expect(screen.getByText('Domain verified')).toBeInTheDocument()
    expect(screen.getByTitle('lacrypta.ar')).toBeInTheDocument()
    expect(screen.getByTitle('https://lacrypta.ar')).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'nginx rewrite' })).toBeNull()

    await user.click(screen.getByRole('button', { name: 'Done' }))

    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(window.sessionStorage.getItem(ACTIVE_KEY)).toBeNull()
    expect(window.sessionStorage.getItem(RESULT_KEY)).toBeNull()
  })

  it('does not call a domain connected when discovery fails, and shows the rewrite for the detected server', async () => {
    await verifyWith(probeResult('rewrite-needed'))

    await heading('Route .well-known here')
    expect(
      screen.queryByRole('heading', { name: 'Domain successfully connected' })
    ).toBeNull()
    expect(
      screen.getByText('Proxy /.well-known to this instance.')
    ).toBeInTheDocument()
    expect(screen.getByText('LNURL returned 404')).toBeInTheDocument()
    expect(screen.getByText('NIP-05 returned 404')).toBeInTheDocument()
    expect(screen.getByText(NGINX.snippet)).toBeInTheDocument()
    expect(screen.getByText('Reload nginx afterwards.')).toBeInTheDocument()
    // The server was recognised: there is nothing to choose.
    expect(screen.queryByLabelText('Search infrastructure')).toBeNull()
  })

  it('asks which server is in use when it could not be detected, before showing any rewrite', async () => {
    const { user } = await verifyWith(
      probeResult('rewrite-needed', {
        platform: {
          kind: 'unknown',
          label: 'Unknown',
          confidence: 'low',
          evidence: []
        }
      })
    )

    expect(
      screen.getByText(
        'Choose your backend to see the right rewrite instructions.'
      )
    ).toBeInTheDocument()
    expect(
      screen.getByText('Choose an infrastructure option first.')
    ).toBeInTheDocument()
    expect(screen.queryByText(NGINX.snippet)).toBeNull()

    await user.click(screen.getByRole('button', { name: 'Caddy' }))

    expect(screen.getByRole('button', { name: 'Caddy' })).toHaveAttribute(
      'aria-pressed',
      'true'
    )
    expect(screen.getByText(CADDY.snippet)).toBeInTheDocument()
    expect(screen.queryByText(NGINX.snippet)).toBeNull()
    expect(
      screen.queryByText('Choose an infrastructure option first.')
    ).toBeNull()
  })

  it('narrows the server choices by search and says when none match', async () => {
    const { user } = await verifyWith(
      probeResult('pending', {
        platform: {
          kind: 'unknown',
          label: 'Unknown',
          confidence: 'low',
          evidence: []
        }
      })
    )
    await heading('Saved. Check routing next.')

    await user.type(screen.getByLabelText('Search infrastructure'), 'cad')
    expect(screen.getByRole('button', { name: 'Caddy' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'nginx' })).toBeNull()

    await user.type(screen.getByLabelText('Search infrastructure'), 'zzz')
    expect(screen.getByText('No matching infrastructure.')).toBeInTheDocument()
  })

  it('points a WordPress site to the plugin with this instance URL instead of a manual rewrite', async () => {
    await verifyWith(
      probeResult('rewrite-needed', {
        endpoint: 'https://app.lacrypta.ar',
        platform: {
          kind: 'wordpress',
          label: 'WordPress',
          confidence: 'high',
          evidence: []
        }
      })
    )

    await heading('Install the WordPress plugin')
    expect(screen.getByText('WordPress detected')).toBeInTheDocument()
    expect(screen.getByText('https://app.lacrypta.ar')).toBeInTheDocument()
    expect(
      screen.getByRole('link', { name: /Download plugin/ })
    ).toHaveAttribute(
      'href',
      'https://wordpress.org/plugins/lawallet-lightning-address/'
    )
    expect(screen.queryByText(NGINX.snippet)).toBeNull()
  })

  it('offers the WordPress plugin on the connected screen too', async () => {
    await verifyWith(
      probeResult('ready', {
        platform: {
          kind: 'wordpress',
          label: 'WordPress',
          confidence: 'high',
          evidence: []
        }
      })
    )

    await heading('Domain successfully connected')
    expect(screen.getByText('WordPress detected')).toBeInTheDocument()
  })

  it("shows the server's error when the check cannot finish, without claiming success, and re-checks on request", async () => {
    let attempts = 0
    server.use(
      http.post(`*${PROBE}`, () => {
        attempts += 1
        return attempts === 1
          ? HttpResponse.json(
              { error: { message: 'DNS lookup timed out', code: 'TIMEOUT' } },
              { status: 504 }
            )
          : HttpResponse.json(probeResult('ready'))
      })
    )
    const { user } = mount({ initialDomain: 'lacrypta.ar' })
    await user.click(verify())

    await heading('Check could not finish')
    expect(screen.getByText('DNS lookup timed out')).toBeInTheDocument()
    expect(toast.error).toHaveBeenCalledWith('DNS lookup timed out')
    expect(
      screen.queryByRole('heading', { name: 'Domain successfully connected' })
    ).toBeNull()

    await user.click(screen.getByRole('button', { name: 'Re-check' }))

    await heading('Domain successfully connected')
    expect(attempts).toBe(2)
  })

  it('keeps the last result on screen while re-checking, and runs one check at a time', async () => {
    let answer = probeResult('rewrite-needed')
    const probe = heldProbe(() => answer)
    const { user, updateSettings } = mount({ initialDomain: 'lacrypta.ar' })
    await user.click(verify())
    await waitFor(() => expect(probe.received).toBe(1))
    probe.release()
    await heading('Route .well-known here')

    answer = probeResult('ready')
    await user.dblClick(screen.getByRole('button', { name: 'Re-check' }))

    await waitFor(() => expect(probe.received).toBe(2))
    expect(screen.getByRole('button', { name: 'Re-check' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Done' })).toBeDisabled()
    // Still the previous verdict, marked as being checked again.
    expect(
      screen.getByRole('heading', { name: 'Route .well-known here' })
    ).toBeInTheDocument()
    // Each discovery row says it is being checked instead of its old detail.
    expect(screen.queryByText('LNURL returned 404')).toBeNull()

    probe.release()
    await heading('Domain successfully connected')
    expect(probe.received).toBe(2)
    // A re-check never saves the domain again.
    expect(updateSettings).toHaveBeenCalledTimes(1)
  })

  it('keeps the earlier verdict visible when a re-check fails', async () => {
    let attempts = 0
    server.use(
      http.post(`*${PROBE}`, () => {
        attempts += 1
        return attempts === 1
          ? HttpResponse.json(probeResult('rewrite-needed'))
          : HttpResponse.json(
              { error: { message: 'Probe service busy', code: 'BUSY' } },
              { status: 503 }
            )
      })
    )
    const { user } = mount({ initialDomain: 'lacrypta.ar' })
    await user.click(verify())
    await heading('Route .well-known here')

    await user.click(screen.getByRole('button', { name: 'Re-check' }))

    await heading('Check could not finish')
    expect(toast.error).toHaveBeenCalledWith('Probe service busy')
    expect(screen.getByText('LNURL returned 404')).toBeInTheDocument()
  })
})

describe('DomainOnboardingWizard — resuming', () => {
  const active = (startedAt = Date.now()) =>
    JSON.stringify({ domain: 'lacrypta.ar', endpoint: ORIGIN, startedAt })

  it('resumes an interrupted check for the same domain instead of asking again', async () => {
    window.sessionStorage.setItem(ACTIVE_KEY, active())
    const probes = respond('post', PROBE, probeResult('rewrite-needed'))
    const { updateSettings } = mount()

    await heading('Route .well-known here')
    expect(probes).toHaveLength(1)
    expect(probes[0].body).toEqual({
      domain: 'lacrypta.ar',
      endpoint: ORIGIN,
      apiGatewayEndpoint: ORIGIN
    })
    expect(domain()).toHaveValue('lacrypta.ar')
    expect(updateSettings).not.toHaveBeenCalled()
  })

  it('reopens on the result it already had, without checking again', async () => {
    window.sessionStorage.setItem(ACTIVE_KEY, active())
    window.sessionStorage.setItem(
      RESULT_KEY,
      JSON.stringify({ savedAt: Date.now(), result: probeResult('ready') })
    )
    const probes = respond('post', PROBE, probeResult('rewrite-needed'))
    mount()

    await heading('Domain successfully connected')
    await settle()
    expect(probes).toHaveLength(0)
  })

  it.each([
    ['older than two minutes', active(Date.now() - 3 * 60 * 1000)],
    ['corrupt', '{not json'],
    ['incomplete', JSON.stringify({ domain: 'lacrypta.ar' })]
  ])(
    'starts from the form when the remembered check is %s',
    async (_case, stored) => {
      window.sessionStorage.setItem(ACTIVE_KEY, stored)
      const probes = respond('post', PROBE, probeResult('ready'))
      mount({ initialDomain: 'otra.ar' })

      expect(verify()).toBeEnabled()
      expect(domain()).toHaveValue('otra.ar')
      await settle()
      expect(probes).toHaveLength(0)
      expect(window.sessionStorage.getItem(ACTIVE_KEY)).toBeNull()
    }
  )

  it.each([
    [
      'for another domain',
      JSON.stringify({
        savedAt: Date.now(),
        result: probeResult('ready', { domain: 'otra.ar' })
      })
    ],
    [
      'stale',
      JSON.stringify({
        savedAt: Date.now() - 3 * 60 * 1000,
        result: probeResult('ready')
      })
    ],
    ['corrupt', '{not json']
  ])(
    'checks again instead of trusting a remembered result that is %s',
    async (_case, stored) => {
      window.sessionStorage.setItem(ACTIVE_KEY, active())
      window.sessionStorage.setItem(RESULT_KEY, stored)
      const probes = respond('post', PROBE, probeResult('rewrite-needed'))
      mount()

      await heading('Route .well-known here')
      expect(probes).toHaveLength(1)
    }
  )

  it("adopts the page's own check result for the domain being set up", async () => {
    window.sessionStorage.setItem(ACTIVE_KEY, active())
    const probe = heldProbe(() => probeResult('rewrite-needed'))
    const { rerender } = mount({ open: false })

    rerender({ open: true, latestProbeResult: probeResult('ready') })

    await heading('Domain successfully connected')
    probe.release()
  })

  it("shows the page's own check error for the domain being set up", async () => {
    window.sessionStorage.setItem(ACTIVE_KEY, active())
    respondError('post', PROBE, 502, 'DNS lookup failed')
    mount({ latestProbeError: 'Domain check failed.' })

    await heading('Check could not finish')
  })

  it('forgets everything when closed, so the next open starts from the saved values', async () => {
    respond('post', PROBE, probeResult('rewrite-needed'))
    const { user, rerender, onOpenChange } = mount({
      initialDomain: 'lacrypta.ar'
    })
    await user.click(verify())
    await heading('Route .well-known here')

    await user.click(screen.getByRole('button', { name: 'Done' }))
    expect(onOpenChange).toHaveBeenCalledWith(false)
    rerender({ open: false })
    rerender({ open: true, initialDomain: 'otra.ar' })

    await waitFor(() => expect(domain()).toHaveValue('otra.ar'))
    expect(verify()).toBeEnabled()
    expect(
      within(screen.getByRole('dialog')).queryByRole('heading', {
        name: 'Route .well-known here'
      })
    ).toBeNull()
  })
})
