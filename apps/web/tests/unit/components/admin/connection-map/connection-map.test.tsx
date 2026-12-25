import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Connection, Edge, Node } from '@xyflow/react'
import { server } from '@/tests/mocks/server'
import {
  resetHarness,
  respond,
  respondError,
  settle
} from '@/tests/helpers/client-hooks'
import {
  address,
  apiCard,
  serveConnectionMap,
  wallet
} from '@/tests/helpers/connection-map-fixtures'
import { canvas, flow } from '@/tests/helpers/xyflow-mock'

const toast = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn()
}))

vi.mock('@xyflow/react', async () =>
  (await import('@/tests/helpers/xyflow-mock')).xyflowMock()
)
vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)
vi.mock('sonner', () => ({ toast }))

import { ConnectionMap } from '@/components/admin/connection-map/connection-map'
import { clearApiCache } from '@/lib/client/hooks/use-api'

const LONG_ID = '04a1b2c3d4e5f60718293a4b5c6d7e8f'

/** alice → Savings ← Everyday card; bob, Tips and two more cards unbound. */
function account() {
  return {
    wallets: [
      wallet({ id: 'w1', name: 'Savings' }),
      wallet({ id: 'w2', name: 'Tips' })
    ],
    addresses: [
      address({
        username: 'alice',
        mode: 'CUSTOM_NWC',
        remoteWalletId: 'w1',
        isPrimary: true,
        nwcMode: 'RECEIVE'
      }),
      address({ username: 'bob' })
    ],
    cards: [
      apiCard({ id: 'card-1', title: 'Everyday card', remoteWalletId: 'w1' }),
      apiCard({
        id: 'card-2',
        title: undefined,
        pubkey: 'f'.repeat(64),
        username: 'alice'
      }),
      apiCard({ id: LONG_ID, title: undefined })
    ]
  }
}

/** Renders the map and waits for the canvas to mount. */
async function setup(
  data: Parameters<typeof serveConnectionMap>[0] = account()
) {
  serveConnectionMap(data)
  render(<ConnectionMap />)
  await waitFor(() => expect(flow.props).not.toBeNull())
  return data
}

const wires = () =>
  (canvas().edges ?? []).map(edge => `${edge.source} -> ${edge.target}`)
const edge = (id: string) => canvas().edges!.find(e => e.id === id) as Edge
const node = (id: string) => canvas().nodes!.find(n => n.id === id) as Node
const connection = (source: string, target: string): Connection => ({
  source,
  target,
  sourceHandle: null,
  targetHandle: null
})
const noEvent = {} as never

/** Drops a new wire from one handle onto another. */
const drag = (source: string, target: string) =>
  act(() => canvas().onConnect!(connection(source, target)))

/** Drags the loose end of an existing wire onto another handle. */
const rewire = (id: string, source: string, target: string) =>
  act(() => {
    canvas().onReconnectStart!(noEvent, edge(id), 'target')
    canvas().onReconnect!(edge(id), connection(source, target))
    canvas().onReconnectEnd!(noEvent, edge(id), 'target', noEvent)
  })

/** Drags the loose end of a wire into empty space. */
const dropInSpace = (id: string) =>
  act(() => {
    canvas().onReconnectStart!(noEvent, edge(id), 'target')
    canvas().onReconnectEnd!(noEvent, edge(id), 'target', noEvent)
  })

beforeEach(() => {
  vi.clearAllMocks()
  flow.props = null
  clearApiCache()
  resetHarness()
})

describe('ConnectionMap graph', () => {
  it('mounts the canvas only once every source has answered', async () => {
    serveConnectionMap(account())
    let release!: () => void
    const gate = new Promise<void>(resolve => (release = resolve))
    server.use(
      http.get('*/api/wallet/cards', async () => {
        await gate
        return HttpResponse.json(account().cards)
      })
    )
    render(<ConnectionMap />)

    await settle(60)
    expect(flow.props).toBeNull()
    expect(screen.queryByText('Savings')).toBeNull()

    release()
    expect(await screen.findByText('Savings')).toBeInTheDocument()
    expect(screen.getByText('Everyday card')).toBeInTheDocument()
  })

  it('draws every address, wallet and card, wired only where one is bound', async () => {
    await setup()

    await waitFor(() =>
      expect(canvas().nodes!.map(n => n.id)).toEqual([
        'header:addresses',
        'la:alice',
        'la:bob',
        'header:wallets',
        'wallet:w1',
        'wallet:w2',
        'header:cards',
        'card:card-1',
        'card:card-2',
        `card:${LONG_ID}`
      ])
    )
    expect(wires()).toEqual([
      'la:alice -> wallet:w1',
      'wallet:w1 -> card:card-1'
    ])

    expect(
      within(screen.getByTestId('la:alice')).getByText('CUSTOM_NWC')
    ).toBeInTheDocument()
    expect(screen.getByTestId('la:alice')).toHaveTextContent(
      'alice@lawallet.example'
    )
    expect(screen.getByTestId('la:bob')).toHaveTextContent('IDLE')
    expect(screen.getByTestId('wallet:w2')).toHaveTextContent('NWC · active')
    expect(
      await within(screen.getByTestId('wallet:w1')).findByText('2,100 sats')
    ).toBeInTheDocument()
    expect(
      screen.getByText(
        'Drag a dot to bind. Drop a wire on empty space to unbind.'
      )
    ).toBeInTheDocument()
  })

  it('names a card by its title, then its owner address, then its shortened id', async () => {
    await setup()

    await screen.findByTestId('card:card-1')
    expect(screen.getByTestId('card:card-1')).toHaveTextContent('Everyday card')
    expect(
      within(screen.getByTestId('card:card-1')).getByText('unpaired')
    ).toBeInTheDocument()
    expect(screen.getByTestId('card:card-2')).toHaveTextContent('alice')
    expect(
      within(screen.getByTestId('card:card-2')).getByText('paired')
    ).toBeInTheDocument()
    expect(screen.getByTestId(`card:${LONG_ID}`)).toHaveTextContent(
      '04a1b2c3...5c6d7e8f'
    )
  })

  it('marks the primary address and the wallet it is bound to', async () => {
    await setup()

    await screen.findByTestId('wallet:w1')
    expect(
      within(screen.getByTestId('la:alice')).getByLabelText('Primary')
    ).toBeInTheDocument()
    expect(
      within(screen.getByTestId('wallet:w1')).getByLabelText('Primary')
    ).toBeInTheDocument()
    expect(
      within(screen.getByTestId('wallet:w2')).queryByLabelText('Primary')
    ).toBeNull()
    expect(
      within(screen.getByTestId('la:bob')).queryByLabelText('Primary')
    ).toBeNull()
  })

  it('says there is nothing to map for an empty account', async () => {
    await setup({})

    expect(await screen.findByText('Nothing here yet.')).toBeInTheDocument()
    expect(canvas().nodes).toEqual([])
    expect(canvas().edges).toEqual([])
    expect(screen.queryByText(/Drag a dot to bind/)).toBeNull()
    expect(
      screen.queryByRole('button', { name: 'Create LNCurl wallet' })
    ).toBeNull()
  })

  it('does not say there is nothing when the account cannot be read', async () => {
    serveConnectionMap({})
    for (const path of [
      '/api/remote-wallets',
      '/api/wallet/addresses',
      '/api/wallet/cards'
    ])
      respondError('get', path, 500, 'Something broke')
    render(<ConnectionMap />)

    expect(await screen.findByText('Something broke')).toBeInTheDocument()
    expect(screen.queryByText('Nothing here yet.')).toBeNull()
  })

  it.each([
    '/api/wallet/addresses',
    '/api/wallet/cards',
    '/api/remote-wallets/forwarding-map'
  ])('says that part is missing when only %s cannot be read', async path => {
    serveConnectionMap({ wallets: [wallet({ id: 'w1', name: 'Savings' })] })
    respondError('get', path, 500, 'Something broke')
    render(<ConnectionMap />)

    expect(
      await screen.findByText('Part of your account could not be read')
    ).toBeInTheDocument()
  })

  it('says what is missing when one list cannot be read, and reads it again', async () => {
    const data = {
      settings: { lncurl_enabled: 'true' },
      addresses: [address({ username: 'alice' })],
      wallets: [wallet({ id: 'w1', name: 'Savings' })]
    }
    serveConnectionMap(data)
    respondError('get', '/api/remote-wallets', 500, 'Something broke')
    render(<ConnectionMap />)

    expect(
      await screen.findByText('Part of your account could not be read')
    ).toBeInTheDocument()
    expect(screen.getByTestId('la:alice')).toBeInTheDocument()
    // Whoever owns wallets that were not read is not offered a first one.
    expect(
      screen.queryByRole('button', { name: 'Create LNCurl wallet' })
    ).toBeNull()

    serveConnectionMap(data)
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByTestId('wallet:w1')).toHaveTextContent('Savings')
    expect(
      screen.queryByText('Part of your account could not be read')
    ).toBeNull()
  })

  it('offers a free LNCurl wallet in place of the missing wallet column and creates it', async () => {
    const data = {
      settings: { lncurl_enabled: 'true' },
      wallets: [] as ReturnType<typeof wallet>[]
    }
    const created = respond('post', '/api/remote-wallets/lncurl', () => {
      data.wallets.push(wallet({ id: 'w9', name: 'LNCurl wallet' }))
      respond('get', '/api/remote-wallets/w9/balance', { balanceSats: 0 })
      return data.wallets[0]
    })
    await setup(data)

    await userEvent.click(
      await screen.findByRole('button', { name: 'Create LNCurl wallet' })
    )

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('LNCurl wallet created')
    )
    expect(created).toHaveLength(1)
    // The placeholder gives way to the real wallet.
    expect(await screen.findByTestId('wallet:w9')).toHaveTextContent(
      'LNCurl wallet'
    )
    expect(
      screen.queryByRole('button', { name: 'Create LNCurl wallet' })
    ).toBeNull()
  })

  it('says why the LNCurl wallet could not be created', async () => {
    respondError(
      'post',
      '/api/remote-wallets/lncurl',
      429,
      'LNCurl is rate limited'
    )
    await setup({ settings: { lncurl_enabled: 'true' } })

    await userEvent.click(
      await screen.findByRole('button', { name: 'Create LNCurl wallet' })
    )

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('LNCurl is rate limited')
    )
    expect(
      screen.getByRole('button', { name: 'Create LNCurl wallet' })
    ).toBeEnabled()
  })
})

describe('ConnectionMap selection', () => {
  it('opens the address, and from it the wallet it is bound to', async () => {
    await setup()

    await userEvent.click(await screen.findByText('CUSTOM_NWC'))

    const dialog = await screen.findByRole('dialog', {
      name: 'Lightning address'
    })
    expect(
      within(dialog).getByRole('link', { name: 'Edit address' })
    ).toHaveAttribute('href', '/admin/addresses/alice')

    await userEvent.click(
      within(dialog).getByRole('button', { name: /Savings/ })
    )

    expect(
      await screen.findByRole('dialog', { name: /Savings/ })
    ).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Edit address' })).toBeNull()
  })

  it('opens the card, and from it the address of its owner', async () => {
    await setup()

    await userEvent.click(await screen.findByTestId('card:card-2'))

    const dialog = await screen.findByRole('dialog', { name: /Card\s*alice/ })
    expect(within(dialog).getByText('Paired')).toBeInTheDocument()
    expect(
      within(dialog).getByText('None (uses primary wallet)')
    ).toBeInTheDocument()
    expect(
      within(dialog).getByRole('link', { name: 'View card' })
    ).toHaveAttribute('href', '/admin/cards/card-2')

    await userEvent.click(within(dialog).getByRole('button', { name: 'alice' }))

    expect(
      await screen.findByRole('dialog', { name: 'Lightning address' })
    ).toBeInTheDocument()
  })

  it('opens the wallet that is clicked', async () => {
    await setup()

    await userEvent.click(await screen.findByText('Tips'))

    expect(
      await screen.findByRole('dialog', { name: /Tips/ })
    ).toBeInTheDocument()
  })

  it('opens nothing for a column header', async () => {
    await setup()

    await userEvent.click(await screen.findByText('Remote wallets'))

    await settle()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('closes the detail on Escape', async () => {
    await setup()
    await userEvent.click(await screen.findByText('Tips'))
    await screen.findByRole('dialog')

    await userEvent.keyboard('{Escape}')

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })
})

describe('ConnectionMap binding', () => {
  it('binds an address to the wallet its wire is dropped on, and draws the wire', async () => {
    const data = await setup()
    const puts = respond(
      'put',
      '/api/wallet/addresses/bob',
      () =>
        (data.addresses![1] = address({
          username: 'bob',
          mode: 'CUSTOM_NWC',
          remoteWalletId: 'w2'
        }))
    )

    await drag('la:bob', 'wallet:w2')

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('bob bound to wallet')
    )
    expect(puts.map(p => p.body)).toEqual([
      { mode: 'CUSTOM_NWC', remoteWalletId: 'w2' }
    ])
    await waitFor(() => expect(wires()).toContain('la:bob -> wallet:w2'))
  })

  it('sends nothing when the address is already bound to that wallet', async () => {
    await setup()
    const puts = respond('put', '/api/wallet/addresses/alice', address({}))

    await drag('la:alice', 'wallet:w1')

    expect(toast.info).toHaveBeenCalledWith(
      'alice is already bound to that wallet'
    )
    await settle()
    expect(puts).toHaveLength(0)
  })

  it('shows the server reason when a binding is refused', async () => {
    await setup()
    respondError('put', '/api/wallet/addresses/bob', 409, 'Wallet is revoked')

    await drag('la:bob', 'wallet:w2')

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Wallet is revoked')
    )
    expect(toast.success).not.toHaveBeenCalled()
    expect(wires()).not.toContain('la:bob -> wallet:w2')
  })

  it('does not claim success when the server left the address on another wallet', async () => {
    await setup()
    respond(
      'put',
      '/api/wallet/addresses/bob',
      address({ username: 'bob', mode: 'CUSTOM_NWC', remoteWalletId: 'w1' })
    )

    await drag('la:bob', 'wallet:w2')

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Wallet binding did not change')
    )
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('moves an address to another wallet when its wire is dragged there', async () => {
    await setup()
    const puts = respond(
      'put',
      '/api/wallet/addresses/alice',
      address({ username: 'alice', mode: 'CUSTOM_NWC', remoteWalletId: 'w2' })
    )

    await rewire('e:la:alice->w1', 'la:alice', 'wallet:w2')

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('alice bound to wallet')
    )
    // One rebind, and no disconnect for the same drag.
    expect(puts.map(p => p.body)).toEqual([
      { mode: 'CUSTOM_NWC', remoteWalletId: 'w2' }
    ])
  })

  it('lets only the wallet end of a wire be moved', async () => {
    await setup()

    // The address is the source of its wire, and the card the target of its own.
    expect(edge('e:la:alice->w1').reconnectable).toBe('target')
    expect(
      canvas().edges!.find(e => e.target === 'card:card-1')!.reconnectable
    ).toBe('source')
  })

  it('keeps the wallet when the wire is released on a wrong dot', async () => {
    await setup()
    const puts = respond(
      'put',
      '/api/wallet/addresses/alice',
      address({ username: 'alice' })
    )

    await act(() => {
      canvas().onReconnectStart!(noEvent, edge('e:la:alice->w1'), 'target')
      canvas().onReconnectEnd!(noEvent, edge('e:la:alice->w1'), 'target', {
        isValid: false,
        toHandle: { nodeId: 'card:card-1', type: 'target' }
      } as never)
    })
    await settle(60)

    expect(puts).toHaveLength(0)
  })

  it('disconnects an address whose wire is dropped on empty space', async () => {
    const data = await setup()
    const puts = respond(
      'put',
      '/api/wallet/addresses/alice',
      () => (data.addresses![0] = address({ username: 'alice' }))
    )

    await dropInSpace('e:la:alice->w1')

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('alice disconnected')
    )
    expect(puts.map(p => p.body)).toEqual([{ mode: 'IDLE' }])
    await waitFor(() => expect(wires()).not.toContain('la:alice -> wallet:w1'))
  })

  it('says why an address could not be disconnected and keeps its wire', async () => {
    await setup()
    respondError('put', '/api/wallet/addresses/alice', 500, 'Database is down')

    await dropInSpace('e:la:alice->w1')

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Database is down')
    )
    expect(wires()).toContain('la:alice -> wallet:w1')
  })

  it('binds a card to the wallet whose dot is dragged onto it', async () => {
    const data = await setup()
    const patches = respond('patch', '/api/wallet/cards/card-2', () => {
      data.cards![1] = { ...data.cards![1], remoteWalletId: 'w2' }
      return data.cards![1]
    })

    await drag('wallet:w2', 'card:card-2')

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('Card bound to wallet')
    )
    expect(patches.map(p => p.body)).toEqual([{ remoteWalletId: 'w2' }])
    await waitFor(() => expect(wires()).toContain('wallet:w2 -> card:card-2'))
  })

  it('moves a card to another wallet when its wire is dragged there', async () => {
    await setup()
    const patches = respond(
      'patch',
      '/api/wallet/cards/card-1',
      apiCard({ id: 'card-1', remoteWalletId: 'w2' })
    )

    await rewire('e:card:w1->card-1', 'wallet:w2', 'card:card-1')

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('Card bound to wallet')
    )
    expect(patches.map(p => p.body)).toEqual([{ remoteWalletId: 'w2' }])
  })

  it('unbinds a card whose wire is dropped on empty space', async () => {
    await setup()
    const patches = respond(
      'patch',
      '/api/wallet/cards/card-1',
      apiCard({ id: 'card-1' })
    )

    await dropInSpace('e:card:w1->card-1')

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('Card unbound')
    )
    expect(patches.map(p => p.body)).toEqual([{ remoteWalletId: null }])
  })

  it.each([
    ['bind', () => drag('wallet:w2', 'card:card-2'), 'card-2'],
    ['unbind', () => dropInSpace('e:card:w1->card-1'), 'card-1']
  ])(
    'shows the server reason when a card %s is refused',
    async (_, gesture, id) => {
      await setup()
      respondError('patch', `/api/wallet/cards/${id}`, 403, 'Not your card')

      await gesture()

      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith('Not your card')
      )
      expect(toast.success).not.toHaveBeenCalled()
    }
  )

  it('accepts only address→wallet and wallet→card drops, on the matching handle', async () => {
    await setup()
    const valid = (c: Partial<Connection>) =>
      canvas().isValidConnection!({ ...connection('', ''), ...c })

    expect(valid({ source: 'la:bob', target: 'wallet:w1' })).toBe(true)
    expect(
      valid({ source: 'la:bob', target: 'wallet:w1', targetHandle: 'from-la' })
    ).toBe(true)
    expect(valid({ source: 'wallet:w1', target: 'card:card-2' })).toBe(true)
    expect(
      valid({
        source: 'wallet:w1',
        target: 'card:card-2',
        sourceHandle: 'to-card'
      })
    ).toBe(true)

    expect(
      valid({ source: 'la:bob', target: 'wallet:w1', targetHandle: 'to-card' })
    ).toBe(false)
    expect(
      valid({
        source: 'wallet:w1',
        target: 'card:card-2',
        sourceHandle: 'from-la'
      })
    ).toBe(false)
    expect(valid({ source: 'la:bob', target: 'card:card-2' })).toBe(false)
    expect(valid({ source: 'card:card-2', target: 'wallet:w1' })).toBe(false)
    expect(valid({ source: 'wallet:w1', target: 'wallet:w2' })).toBe(false)
  })

  it('ignores a wire dropped where it means nothing', async () => {
    await setup()
    const puts = respond('put', '/api/wallet/addresses/bob', address({}))
    const patches = respond('patch', '/api/wallet/cards/card-2', apiCard())

    await drag('la:bob', 'card:card-2')
    await drag('wallet:w1', 'wallet:w2')
    await rewire('e:la:alice->w1', 'la:alice', 'card:card-2')

    await settle()
    expect(puts).toHaveLength(0)
    expect(patches).toHaveLength(0)
    expect(toast.success).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
  })
})

describe('ConnectionMap hover', () => {
  const hoverEdge = (id: string) =>
    act(() => canvas().onEdgeMouseEnter!(noEvent, edge(id)))

  it('explains the binding of the wire under the pointer, and only that one', async () => {
    await setup()

    await hoverEdge('e:la:alice->w1')

    expect(
      screen.getByText('Bound to this specific wallet')
    ).toBeInTheDocument()
    expect(screen.queryByText('Card spends from this wallet')).toBeNull()

    act(() => canvas().onEdgeMouseLeave!(noEvent, edge('e:la:alice->w1')))
    expect(screen.queryByText('Bound to this specific wallet')).toBeNull()
  })

  it('dims the wires outside the chain of the hovered node', async () => {
    const data = account()
    data.addresses[1] = address({
      username: 'bob',
      mode: 'CUSTOM_NWC',
      remoteWalletId: 'w2'
    })
    await setup(data)

    act(() => canvas().onNodeMouseEnter!(noEvent, node('la:bob')))

    expect(screen.getByTestId('wire:e:la:bob->w2')).toHaveStyle({
      opacity: '1'
    })
    expect(screen.getByTestId('wire:e:la:alice->w1')).toHaveStyle({
      opacity: '0.3'
    })
    expect(screen.getByTestId('wire:e:card:w1->card-1')).toHaveStyle({
      opacity: '0.3'
    })

    act(() => canvas().onNodeMouseLeave!(noEvent, node('la:bob')))
    expect(screen.getByTestId('wire:e:la:alice->w1')).toHaveStyle({
      opacity: '1'
    })
  })

  it.each([
    ['panning the canvas', () => canvas().onMoveStart!(noEvent, noEvent)],
    ['dragging a wire', () => canvas().onConnectStart!(noEvent, noEvent)]
  ])('leaves the hover alone while %s', async (_, start) => {
    await setup()

    act(() => start())
    await hoverEdge('e:la:alice->w1')
    act(() => canvas().onNodeMouseEnter!(noEvent, node('la:bob')))

    expect(screen.queryByText('Bound to this specific wallet')).toBeNull()
    expect(screen.getByTestId('wire:e:la:alice->w1')).toHaveStyle({
      opacity: '1'
    })
  })

  it('follows the pointer again once the pan or the drag ends', async () => {
    await setup()

    act(() => {
      canvas().onMoveStart!(noEvent, noEvent)
      canvas().onConnectStart!(noEvent, noEvent)
    })
    act(() => {
      canvas().onMoveEnd!(noEvent, noEvent)
      canvas().onConnectEnd!(noEvent, noEvent)
    })
    await hoverEdge('e:card:w1->card-1')

    expect(screen.getByText('Card spends from this wallet')).toBeInTheDocument()
  })
})
