import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within
} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { HttpResponse } from 'msw'
import { hashPayload } from 'nostr-tools/nip98'
import {
  captureRequests,
  installExtension,
  readNip98
} from '@/tests/helpers/api-docs'
import { settle } from '@/tests/helpers/client-hooks'

// Scalar is replaced at its module boundary by a stand-in that records the
// configuration the page hands it (the document URL and the session token,
// neither of which shows in Scalar's DOM) and renders the markup the page
// decorates. That markup is copied from what @scalar/api-reference 1.80
// renders; `api-docs-scalar-renderer.test.tsx` checks it against the real one.
const scalar = vi.hoisted(() => ({
  configs: [] as Array<{ url: string; token: string | undefined }>,
  /** Where the reference may send requests. */
  targets: [] as Array<{ servers: string[]; proxyUrl: string }>
}))

interface ScalarConfiguration {
  url: string
  servers: Array<{ url: string }>
  proxyUrl: string
  authentication?: {
    securitySchemes: { BearerJWT: { token: string } }
  }
}

vi.mock('@scalar/api-reference-react/style.css', () => ({}))
vi.mock('@scalar/api-reference-react', () => ({
  ApiReferenceReact: ({
    configuration
  }: {
    configuration: ScalarConfiguration
  }) => {
    scalar.targets.push({
      servers: configuration.servers.map(s => s.url),
      proxyUrl: configuration.proxyUrl
    })
    scalar.configs.push({
      url: configuration.url,
      token: configuration.authentication?.securitySchemes.BearerJWT.token
    })
    return (
      <div>
        <aside>
          <button type="button">Close Group - Cards</button>
          <a href="#tag/cards/POST/api/cards">
            <div className="group/button-label">Create card</div>
            <span className="sidebar-heading-type sidebar-heading-type--post">
              POST
            </span>
          </a>
        </aside>
        {PANELS.map(panel => (
          <section key={panel.id} id={panel.id} aria-label={panel.title}>
            <h3>{panel.title}</h3>
            {panel.auth && (
              <div>
                <button type="button" className="security-requirement-badge">
                  Auth Required
                </button>
              </div>
            )}
          </section>
        ))}
      </div>
    )
  }
}))

import { ApiDocsClient } from '@/app/api-docs/api-docs-client'
import ApiDocsPage, { metadata } from '@/app/api-docs/page'

const ORIGIN = 'http://localhost:3000'
const OTHER = 'https://api.community.test'
const OTHER_SPEC = `/api/openapi.json?serverUrl=${encodeURIComponent(OTHER)}`
const SELECTION_KEY = 'lawallet-nwc.api-docs.server-selection'
const JWT = 'eyJhbGciOiJIUzI1NiJ9.minted-for-community.signature'
const CONNECT = 'Connect with extension (NIP-07)'

const PANELS = [
  { id: 'api-1/tag/cards/POST/api/cards', title: 'Create card', auth: true },
  { id: 'api-1/tag/cards/GET/api/cards/{id}', title: 'Get card', auth: true },
  {
    id: 'api-1/tag/cards/PUT/api/cards/{id}',
    title: 'Update card',
    auth: true
  },
  {
    id: 'api-1/tag/lightning-addresses/GET/api/lightning-addresses',
    title: 'List addresses',
    auth: true
  },
  { id: 'api-1/tag/system/GET/api/health', title: 'Health', auth: false },
  { id: 'api-1/tag/system/GET/api/internal', title: 'Internal', auth: true }
]

const json = (schema: unknown) => ({
  content: { 'application/json': { schema } }
})

const SPEC = {
  openapi: '3.1.0',
  info: { title: 'Test API', version: '1' },
  paths: {
    '/api/cards': {
      // A path item also carries keys that are not operations.
      parameters: [],
      post: {
        tags: ['Cards'],
        summary: 'Create card',
        'x-required-role': 'ADMIN',
        security: [{ NIP98: [] }, { BearerJWT: [] }],
        requestBody: json({ $ref: '#/components/schemas/CreateCard' })
      }
    },
    '/api/cards/{id}': {
      get: {
        tags: ['Cards'],
        summary: 'Get card',
        'x-required-role': 'USER',
        security: [{ NIP98: [] }]
      },
      put: {
        tags: ['Cards'],
        summary: 'Update card',
        'x-required-role': 'OPERATOR',
        security: [{ NIP98: [] }],
        requestBody: json({
          type: 'object',
          properties: {
            front: { $ref: '#/components/schemas/Design' },
            back: { $ref: '#/components/schemas/Design' }
          }
        })
      }
    },
    '/api/lightning-addresses': {
      get: {
        tags: ['Lightning Addresses'],
        summary: 'List addresses',
        'x-required-role': 'VIEWER',
        security: [{ BearerJWT: [] }]
      }
    },
    '/api/health': {
      get: {
        tags: ['System'],
        summary: 'Health',
        'x-required-role': 'PUBLIC'
      }
    },
    '/api/internal': {
      get: {
        tags: ['System'],
        summary: 'Internal',
        security: [{ NIP98: [] }]
      }
    }
  },
  components: {
    schemas: {
      Design: { type: 'object', properties: { id: { type: 'string' } } },
      CreateCard: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          kind: { enum: ['ntag424', 'other'] },
          amount: { type: 'integer' },
          enabled: { type: 'boolean' },
          label: { type: 'string', example: 'My card' },
          currency: { type: 'string', default: 'sat' },
          tags: { type: 'array', items: { type: 'string' } },
          design: { $ref: '#/components/schemas/Design' },
          meta: { type: 'object' },
          // Self-reference, a schema that does not exist, and one that
          // lives in another document: none can be drafted.
          parent: { $ref: '#/components/schemas/CreateCard' },
          missing: { $ref: '#/components/schemas/Nope' },
          external: { $ref: 'https://schemas.test/card.json' }
        }
      }
    }
  }
}

/** Plays the docs host (serves the document) and the selected API server. */
function playServers() {
  return captureRequests(request => {
    const url = new URL(request.url)
    if (url.origin === ORIGIN && url.pathname === '/api/openapi.json') {
      return HttpResponse.json(SPEC)
    }
    if (url.pathname === '/api/jwt') return HttpResponse.json({ token: JWT })
    return HttpResponse.json({ ok: true })
  })
}

const panel = (title: string) => screen.getByRole('region', { name: title })
const lastConfig = () => scalar.configs[scalar.configs.length - 1]

/** Renders the page and waits until the document has been read. */
async function openDocs() {
  render(<ApiDocsClient />)
  await within(
    await screen.findByRole('region', { name: 'Create card' })
  ).findByText('ADMIN')
}

async function connect(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: CONNECT }))
  await screen.findByRole('button', { name: 'Disconnect Nostr extension' })
}

function everythingStored() {
  const dump: string[] = []
  for (const storage of [localStorage, sessionStorage]) {
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i)!
      dump.push(key, storage.getItem(key) ?? '')
    }
  }
  return dump.join('\n')
}

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  scalar.configs.length = 0
  scalar.targets.length = 0
  // The page swaps `window.fetch` while an extension is connected. A browser
  // allows that; Vitest's happy-dom global is read-only until it is stubbed.
  vi.stubGlobal('fetch', globalThis.fetch)
})

afterEach(() => {
  // Unmount first: the page puts the original `fetch` back on the way out.
  cleanup()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('ApiDocsClient: which server the docs talk to', () => {
  it('reads the OpenAPI document from the docs host when no server was chosen', async () => {
    const seen = playServers()

    await openDocs()

    expect(seen.map(r => `${r.method} ${r.url}`)).toEqual([
      `GET ${ORIGIN}/api/openapi.json`
    ])
    expect(lastConfig()).toEqual({ url: '/api/openapi.json', token: undefined })
    expect(screen.getByRole('button', { name: ORIGIN })).toBeInTheDocument()
  })

  it('asks for the document of the server chosen on a previous visit', async () => {
    localStorage.setItem(SELECTION_KEY, OTHER)
    const seen = playServers()

    await openDocs()

    expect(screen.getByRole('button', { name: OTHER })).toBeInTheDocument()
    expect(lastConfig()).toEqual({ url: OTHER_SPEC, token: undefined })
    expect(seen.map(r => `${r.method} ${r.url}`)).toContain(
      `GET ${ORIGIN}${OTHER_SPEC}`
    )
    // Nothing is sent to the chosen server just by opening the page.
    expect(seen.filter(r => new URL(r.url).origin === OTHER)).toEqual([])
  })

  it.each([
    'javascript:alert(1)',
    'https://admin:hunter2@tampered.test',
    'https:tampered.test'
  ])('ignores the remembered server %s', async stored => {
    localStorage.setItem(SELECTION_KEY, stored)
    playServers()

    await openDocs()

    expect(lastConfig().url).toBe('/api/openapi.json')
    expect(screen.getByRole('button', { name: ORIGIN })).toBeInTheDocument()
  })

  it('lets the reference call the selected server only, and directly', async () => {
    const user = userEvent.setup()
    localStorage.setItem(SELECTION_KEY, OTHER)
    playServers()
    await openDocs()
    expect(scalar.targets.at(-1)).toEqual({ servers: [OTHER], proxyUrl: '' })

    await user.click(screen.getByRole('button', { name: OTHER }))
    await user.click(screen.getByRole('option', { name: /Public beta/ }))

    await waitFor(() =>
      expect(scalar.targets.at(-1)).toEqual({ servers: [ORIGIN], proxyUrl: '' })
    )
  })

  it('starts on the server the operator pinned, until the user picks another', async () => {
    playServers()

    const { unmount } = render(<ApiDocsClient defaultServer={OTHER} />)
    expect(
      await screen.findByRole('button', { name: OTHER })
    ).toBeInTheDocument()
    await waitFor(() => expect(scalar.targets.at(-1)?.servers).toEqual([OTHER]))
    unmount()

    localStorage.setItem(SELECTION_KEY, 'https://picked.test')
    render(<ApiDocsClient defaultServer={OTHER} />)
    expect(
      await screen.findByRole('button', { name: 'https://picked.test' })
    ).toBeInTheDocument()
  })

  it('switches the document to the server the user picks', async () => {
    const user = userEvent.setup()
    localStorage.setItem(SELECTION_KEY, OTHER)
    playServers()
    await openDocs()

    await user.click(screen.getByRole('button', { name: OTHER }))
    await user.click(screen.getByRole('option', { name: /Public beta/ }))

    await waitFor(() =>
      expect(lastConfig()).toEqual({
        url: '/api/openapi.json',
        token: undefined
      })
    )
    expect(localStorage.getItem(SELECTION_KEY)).toBe(ORIGIN)
  })

  it.each([
    [
      'an error instead of a document',
      () => HttpResponse.json({ error: { message: 'boom' } }, { status: 500 })
    ],
    [
      'a page that is not JSON',
      () => new HttpResponse('<html>Bad gateway</html>', { status: 502 })
    ]
  ])(
    'keeps the server selector and the reference on screen when the docs host answers %s',
    async (_, reply) => {
      const user = userEvent.setup()
      captureRequests(reply)

      render(<ApiDocsClient />)

      // Scalar loads the same URL itself and reports the failure (see
      // api-docs-scalar-renderer.test.tsx); the page must not take it down.
      expect(await screen.findByText('API server')).toBeInTheDocument()
      await settle()
      expect(lastConfig().url).toBe('/api/openapi.json')
      expect(panel('Create card')).not.toHaveTextContent('ADMIN')
      expect(
        screen.queryByRole('button', { name: 'Sign with NIP-07' })
      ).toBeNull()
      await user.click(screen.getByRole('button', { name: ORIGIN }))
      expect(screen.getByRole('listbox')).toBeInTheDocument()
    }
  )
})

describe('ApiDocsClient: what it adds to each operation', () => {
  it('labels each operation with the role it requires, and only those the document marks', async () => {
    playServers()

    await openDocs()

    const role = (title: string, hint: string) =>
      within(panel(title)).getByTitle(hint)
    expect(role('Create card', 'Requires ADMIN role')).toHaveTextContent(
      'ADMIN'
    )
    expect(role('Get card', 'Any authenticated user')).toHaveTextContent('USER')
    expect(
      role('Update card', 'Requires OPERATOR role or higher')
    ).toHaveTextContent('OPERATOR')
    expect(
      role('List addresses', 'Requires VIEWER role or higher')
    ).toHaveTextContent('VIEWER')
    expect(role('Health', 'No authentication required')).toHaveTextContent(
      'PUBLIC'
    )
    expect(panel('Internal')).toHaveTextContent(/^InternalAuth Required$/)
  })

  it('offers NIP-07 signing only on operations that accept NIP-98', async () => {
    playServers()

    await openDocs()

    const offer = (title: string) =>
      within(panel(title)).queryByRole('button', { name: 'Sign with NIP-07' })
    expect(offer('Create card')).toBeInTheDocument()
    expect(offer('Get card')).toBeInTheDocument()
    expect(offer('List addresses')).toBeNull()
    expect(offer('Health')).toBeNull()
    expect(offer('Internal')).toBeNull()
  })

  it('adds each label once however often the reference re-renders', async () => {
    playServers()
    await openDocs()

    document.body.appendChild(document.createElement('div'))
    window.dispatchEvent(new Event('hashchange'))
    await settle(60)

    expect(within(panel('Create card')).getAllByText('ADMIN')).toHaveLength(1)
    expect(
      within(panel('Create card')).getAllByRole('button', {
        name: 'Sign with NIP-07'
      })
    ).toHaveLength(1)
  })

  it('opens the signer for the clicked operation with a body drafted from its schema', async () => {
    const user = userEvent.setup()
    playServers()
    await openDocs()

    await user.click(
      within(panel('Create card')).getByRole('button', {
        name: 'Sign with NIP-07'
      })
    )

    const dialog = screen.getByRole('dialog', { name: 'Sign with NIP-07' })
    expect(within(dialog).getByText('POST')).toBeInTheDocument()
    expect(within(dialog).getByText('/api/cards')).toBeInTheDocument()
    const body = within(dialog).getByRole('textbox') as HTMLTextAreaElement
    expect(JSON.parse(body.value)).toEqual({
      id: '',
      kind: 'ntag424',
      amount: 0,
      enabled: false,
      label: 'My card',
      currency: 'sat',
      tags: [],
      design: { id: '' },
      meta: {}
    })

    await user.click(within(dialog).getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  // Correct: two fields that share a schema are both drafted; only a schema
  // that contains itself is cut.
  it.fails(
    'drafts every field of a body, including two that share a schema',
    async () => {
      const user = userEvent.setup()
      playServers()
      await openDocs()

      await user.click(
        within(panel('Update card')).getByRole('button', {
          name: 'Sign with NIP-07'
        })
      )

      const body = within(screen.getByRole('dialog')).getByRole(
        'textbox'
      ) as HTMLTextAreaElement
      expect(JSON.parse(body.value)).toEqual({
        front: { id: '' },
        back: { id: '' }
      })
    }
  )

  it('does not carry a signed authorization over from one operation to the next', async () => {
    const user = userEvent.setup()
    installExtension()
    playServers()
    await openDocs()

    await user.click(
      within(panel('Create card')).getByRole('button', {
        name: 'Sign with NIP-07'
      })
    )
    await screen.findByText(/Connected as/)
    await user.click(screen.getByRole('button', { name: 'Sign' }))
    await screen.findByDisplayValue(/^Nostr /)
    await user.click(screen.getByRole('button', { name: 'Close' }))
    await user.click(
      within(panel('Get card')).getByRole('button', {
        name: 'Sign with NIP-07'
      })
    )

    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByText('/api/cards/{id}')).toBeInTheDocument()
    expect(within(dialog).queryByDisplayValue(/^Nostr /)).toBeNull()
    expect(
      within(dialog).getByRole('button', { name: 'Send request' })
    ).toBeDisabled()
  })

  it('signs the method, URL and body it sends', async () => {
    const user = userEvent.setup()
    const extension = installExtension()
    const seen = playServers()
    await openDocs()

    await user.click(
      within(panel('Create card')).getByRole('button', {
        name: 'Sign with NIP-07'
      })
    )
    const dialog = screen.getByRole('dialog', { name: 'Sign with NIP-07' })
    await screen.findByText(/Connected as/)
    fireEvent.change(within(dialog).getByRole('textbox'), {
      target: { value: '{"id":"card-1"}' }
    })
    await user.click(screen.getByRole('button', { name: 'Sign' }))
    await screen.findByDisplayValue(/^Nostr /)
    await user.click(screen.getByRole('button', { name: 'Send request' }))
    await screen.findByText('200 OK')

    const [sent] = seen.filter(r => r.method === 'POST')
    expect(JSON.parse(sent.body)).toEqual({ id: 'card-1' })
    expect(readNip98(sent.authorization)).toMatchObject({
      pubkey: extension.pubkey,
      url: sent.url,
      method: 'POST',
      payload: hashPayload(JSON.parse(sent.body))
    })
  })

  it('sends a request signed in the dialog to the selected server and nowhere else', async () => {
    const user = userEvent.setup()
    installExtension()
    localStorage.setItem(SELECTION_KEY, OTHER)
    const seen = playServers()
    await openDocs()

    await user.click(
      within(panel('Create card')).getByRole('button', {
        name: 'Sign with NIP-07'
      })
    )
    await screen.findByText(/Connected as/)
    await user.click(screen.getByRole('button', { name: 'Sign' }))
    await screen.findByDisplayValue(/^Nostr /)
    await user.click(screen.getByRole('button', { name: 'Send request' }))
    await screen.findByText('200 OK')

    const sent = seen.filter(r => r.method === 'POST')
    expect(sent.map(r => r.url)).toEqual([`${OTHER}/api/cards`])
    expect(readNip98(sent[0].authorization).url).toBe(`${OTHER}/api/cards`)
  })
})

describe('ApiDocsClient: a connected extension', () => {
  it('mints the session at the selected server only and hands it to the reference without storing or printing it', async () => {
    const user = userEvent.setup()
    const extension = installExtension()
    localStorage.setItem(SELECTION_KEY, OTHER)
    const seen = playServers()
    await openDocs()
    expect(scalar.configs.every(c => c.token === undefined)).toBe(true)

    await connect(user)

    const calls = seen.filter(r => !r.url.startsWith(`${ORIGIN}/api/openapi`))
    expect(calls.map(r => `${r.method} ${r.url}`)).toEqual([
      `POST ${OTHER}/api/jwt`
    ])
    expect(readNip98(calls[0].authorization)).toMatchObject({
      pubkey: extension.pubkey,
      url: `${OTHER}/api/jwt`,
      method: 'POST'
    })
    expect(lastConfig()).toEqual({ url: OTHER_SPEC, token: JWT })
    expect(everythingStored()).not.toContain(JWT)
    expect(document.body.innerHTML).not.toContain(JWT)
  })

  it('replaces the per-operation signer with a note that requests are signed automatically', async () => {
    const user = userEvent.setup()
    installExtension()
    playServers()
    await openDocs()

    await connect(user)

    const note = await within(panel('Create card')).findByRole('button', {
      name: 'Already connected'
    })
    expect(
      screen.queryByRole('button', { name: 'Sign with NIP-07' })
    ).toBeNull()
    await user.click(note)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('signs each request to a NIP-98 operation for its own URL and method, with a fresh signature every time', async () => {
    const user = userEvent.setup()
    const extension = installExtension()
    localStorage.setItem(SELECTION_KEY, OTHER)
    const seen = playServers()
    await openDocs()
    await connect(user)
    seen.length = 0
    extension.signEvent.mockClear()

    // What Scalar's "Try it" does: fetch(new Request(...)) with the session
    // token it was handed.
    const tryIt = (url: string, method: string, body?: string) =>
      window.fetch(
        new Request(url, {
          method,
          headers: {
            authorization: `Bearer ${JWT}`,
            'content-type': 'application/json'
          },
          body
        })
      )
    await tryIt(`${OTHER}/api/cards`, 'POST', '{"id":"card-1"}')
    await tryIt(`${OTHER}/api/cards/card-1`, 'GET')
    await tryIt(`${OTHER}/api/cards/card-1`, 'GET')

    expect(seen.map(r => `${r.method} ${r.url}`)).toEqual([
      `POST ${OTHER}/api/cards`,
      `GET ${OTHER}/api/cards/card-1`,
      `GET ${OTHER}/api/cards/card-1`
    ])
    expect(seen[0].body).toBe('{"id":"card-1"}')
    const signed = seen.map(r => readNip98(r.authorization))
    expect(signed.map(s => `${s.method} ${s.url}`)).toEqual([
      `POST ${OTHER}/api/cards`,
      `GET ${OTHER}/api/cards/card-1`,
      `GET ${OTHER}/api/cards/card-1`
    ])
    // The body is signed too; a request without one says nothing about it.
    expect(signed.map(s => s.payload)).toEqual([
      hashPayload({ id: 'card-1' }),
      undefined,
      undefined
    ])
    expect(signed.every(s => s.pubkey === extension.pubkey)).toBe(true)
    expect(extension.signEvent).toHaveBeenCalledTimes(3)
  })

  it('leaves a request to an operation that takes only the session token untouched', async () => {
    const user = userEvent.setup()
    const extension = installExtension()
    localStorage.setItem(SELECTION_KEY, OTHER)
    const seen = playServers()
    await openDocs()
    await connect(user)
    seen.length = 0
    extension.signEvent.mockClear()

    await window.fetch(`${OTHER}/api/lightning-addresses`, {
      headers: { authorization: `Bearer ${JWT}` }
    })

    expect(seen).toEqual([
      {
        method: 'GET',
        url: `${OTHER}/api/lightning-addresses`,
        authorization: `Bearer ${JWT}`,
        body: ''
      }
    ])
    expect(extension.signEvent).not.toHaveBeenCalled()
  })

  it('drops the session and stops signing when the user switches to another server', async () => {
    const user = userEvent.setup()
    const extension = installExtension()
    localStorage.setItem(SELECTION_KEY, OTHER)
    const seen = playServers()
    await openDocs()
    await connect(user)

    await user.click(screen.getByRole('button', { name: OTHER }))
    await user.click(screen.getByRole('option', { name: /Public beta/ }))

    expect(
      await screen.findByRole('button', { name: CONNECT })
    ).toBeInTheDocument()
    expect(lastConfig()).toEqual({ url: '/api/openapi.json', token: undefined })
    await within(panel('Create card')).findByRole('button', {
      name: 'Sign with NIP-07'
    })
    seen.length = 0
    extension.signEvent.mockClear()
    await window.fetch(`${ORIGIN}/api/cards`, { method: 'POST' })
    expect(seen.map(r => r.authorization)).toEqual([null])
    expect(extension.signEvent).not.toHaveBeenCalled()
  })

  it('never hands the reference a session minted for one server together with another server’s document', async () => {
    const user = userEvent.setup()
    installExtension()
    localStorage.setItem(SELECTION_KEY, OTHER)
    playServers()
    await openDocs()
    await connect(user)

    await user.click(screen.getByRole('button', { name: OTHER }))
    await user.click(screen.getByRole('option', { name: /Public beta/ }))
    await screen.findByRole('button', { name: CONNECT })

    expect(
      scalar.configs.filter(c => c.token === JWT && c.url !== OTHER_SPEC)
    ).toEqual([])
  })

  it('keeps the session of the new server when the old one answers late', async () => {
    const user = userEvent.setup()
    installExtension()
    localStorage.setItem(SELECTION_KEY, OTHER)
    let answer!: () => void
    const gate = new Promise<void>(resolve => (answer = resolve))
    const seen = captureRequests(async request => {
      const { origin, pathname } = new URL(request.url)
      if (pathname === '/api/openapi.json') return HttpResponse.json(SPEC)
      if (origin === OTHER) await gate
      return HttpResponse.json({ token: origin === OTHER ? 'late' : JWT })
    })
    await openDocs()
    await user.click(screen.getByRole('button', { name: CONNECT }))
    await waitFor(() =>
      expect(seen.map(r => r.url)).toContain(`${OTHER}/api/jwt`)
    )
    await user.click(screen.getByRole('button', { name: OTHER }))
    await user.click(screen.getByRole('option', { name: /Public beta/ }))
    await connect(user)

    answer()
    await settle(60)

    expect(
      screen.getByRole('button', { name: 'Disconnect Nostr extension' })
    ).toBeInTheDocument()
    expect(lastConfig()).toEqual({ url: '/api/openapi.json', token: JWT })
  })

  it('does not use a session that arrives after the user moved to another server', async () => {
    const user = userEvent.setup()
    const extension = installExtension()
    localStorage.setItem(SELECTION_KEY, OTHER)
    let answer!: () => void
    const gate = new Promise<void>(resolve => (answer = resolve))
    const seen = captureRequests(async request => {
      const { pathname } = new URL(request.url)
      if (pathname === '/api/openapi.json') return HttpResponse.json(SPEC)
      if (pathname !== '/api/jwt') return HttpResponse.json({ ok: true })
      await gate
      return HttpResponse.json({ token: JWT })
    })
    await openDocs()
    await user.click(screen.getByRole('button', { name: CONNECT }))
    await waitFor(() =>
      expect(seen.map(r => r.url)).toContain(`${OTHER}/api/jwt`)
    )

    await user.click(screen.getByRole('button', { name: OTHER }))
    await user.click(screen.getByRole('option', { name: /Public beta/ }))
    answer()
    await settle(60)

    expect(screen.getByRole('button', { name: CONNECT })).toBeEnabled()
    expect(scalar.configs.filter(c => c.token === JWT)).toEqual([])
    seen.length = 0
    extension.signEvent.mockClear()
    await window.fetch(`${ORIGIN}/api/cards`, { method: 'POST' })
    expect(seen.map(r => r.authorization)).toEqual([null])
    expect(extension.signEvent).not.toHaveBeenCalled()
  })

  it('signs nothing for a server other than the selected one', async () => {
    const user = userEvent.setup()
    const extension = installExtension()
    localStorage.setItem(SELECTION_KEY, OTHER)
    const seen = playServers()
    await openDocs()
    await connect(user)
    seen.length = 0
    extension.signEvent.mockClear()

    await window.fetch(`${ORIGIN}/api/cards`, { method: 'POST' })

    expect(seen.map(r => r.authorization)).toEqual([null])
    expect(extension.signEvent).not.toHaveBeenCalled()
  })

  it('drops the session and stops signing on Disconnect', async () => {
    const user = userEvent.setup()
    const extension = installExtension()
    const seen = playServers()
    await openDocs()
    await connect(user)

    await user.click(
      screen.getByRole('button', { name: 'Disconnect Nostr extension' })
    )

    expect(
      await screen.findByRole('button', { name: CONNECT })
    ).toBeInTheDocument()
    expect(lastConfig()).toEqual({ url: '/api/openapi.json', token: undefined })
    seen.length = 0
    extension.signEvent.mockClear()
    await window.fetch(`${ORIGIN}/api/cards`, { method: 'POST' })
    expect(seen.map(r => r.authorization)).toEqual([null])
    expect(extension.signEvent).not.toHaveBeenCalled()
  })

  it('stays disconnected, with the reason shown, when the extension refuses', async () => {
    const user = userEvent.setup()
    installExtension({
      signEvent: async () => {
        throw new Error('Signing denied')
      }
    })
    const seen = playServers()
    await openDocs()

    await user.click(screen.getByRole('button', { name: CONNECT }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Signing denied')
    expect(seen.filter(r => r.method === 'POST')).toEqual([])
    expect(lastConfig().token).toBeUndefined()
  })
})

describe('ApiDocsPage', () => {
  it('serves the interactive reference under the API reference title', async () => {
    playServers()

    render(<ApiDocsPage />)

    expect(await screen.findByText('API server')).toBeInTheDocument()
    expect(
      await screen.findByRole('region', { name: 'Create card' })
    ).toBeInTheDocument()
    expect(metadata.title).toBe('LaWallet NWC API Reference')
  })

  it('starts on the server set in the environment', async () => {
    vi.stubEnv('OPENAPI_SERVER_URL', OTHER)
    playServers()

    render(<ApiDocsPage />)

    expect(
      await screen.findByRole('button', { name: OTHER })
    ).toBeInTheDocument()
  })

  it.each(['https://admin:hunter2@pinned.test', 'https:pinned.test'])(
    'starts on the docs host when the environment holds %s',
    async pinned => {
      vi.stubEnv('OPENAPI_SERVER_URL', pinned)
      playServers()

      render(<ApiDocsPage />)

      expect(
        await screen.findByRole('button', { name: ORIGIN })
      ).toBeInTheDocument()
      expect(document.body.innerHTML).not.toContain('pinned.test')
    }
  )
})
