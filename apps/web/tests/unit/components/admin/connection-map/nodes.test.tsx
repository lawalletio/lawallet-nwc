import type { ComponentType } from 'react'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { server } from '@/tests/mocks/server'
import {
  resetHarness,
  respond,
  respondError,
  settle
} from '@/tests/helpers/client-hooks'

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))

vi.mock('@xyflow/react', async () =>
  (await import('@/tests/helpers/xyflow-mock')).xyflowMock()
)
vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)
vi.mock('sonner', () => ({ toast }))

import { nodeTypes } from '@/components/admin/connection-map/nodes'
import { clearApiCache } from '@/lib/client/hooks/use-api'

/** Renders one node the way the canvas does: by its type, id and data. */
function renderNode(
  type: keyof typeof nodeTypes,
  data: Record<string, unknown>,
  id = `${type}:1`
) {
  const NodeType = nodeTypes[type] as unknown as ComponentType<{
    id: string
    data: Record<string, unknown>
  }>
  return render(<NodeType id={id} data={data} />)
}

const walletData = (overrides: Record<string, unknown> = {}) => ({
  walletId: 'w1',
  name: 'Savings',
  type: 'NWC',
  status: 'ACTIVE',
  isDefault: false,
  isProxy: false,
  proxyEnabled: false,
  ...overrides
})

beforeEach(() => {
  vi.clearAllMocks()
  clearApiCache()
  resetHarness()
})

describe('RemoteWalletNode', () => {
  it('shows the wallet with its live balance', async () => {
    respond('get', '/api/remote-wallets/w1/balance', { balanceSats: 21_000 })
    renderNode('remote-wallet', walletData())

    expect(screen.getByText('Savings')).toBeInTheDocument()
    expect(screen.getByText('NWC · active')).toBeInTheDocument()
    expect(screen.getByLabelText('Balance searching')).toHaveTextContent(
      '— sats'
    )
    expect(await screen.findByLabelText('Balance connected')).toHaveTextContent(
      '21,000 sats'
    )
  })

  it('says the balance is unavailable when the wallet does not answer', async () => {
    respondError('get', '/api/remote-wallets/w1/balance', 502, 'Wallet offline')
    renderNode('remote-wallet', walletData())

    expect(await screen.findByLabelText('Balance error')).toHaveTextContent(
      'Unavailable'
    )
  })

  it('asks no balance of a revoked wallet', async () => {
    // Its own id: a late request of another test must not count here.
    const balances = respond('get', '/api/remote-wallets/w3/balance', {
      balanceSats: 1
    })
    renderNode(
      'remote-wallet',
      walletData({ walletId: 'w3', status: 'REVOKED' })
    )

    expect(screen.getByText('NWC · revoked')).toBeInTheDocument()
    expect(screen.getByLabelText('Balance idle')).toHaveTextContent('— sats')
    await settle()
    expect(balances).toHaveLength(0)
  })

  it('marks a wallet that forwards what it receives, and says so when the proxy is paused', async () => {
    respond('get', '/api/remote-wallets/w1/balance', { balanceSats: 0 })
    const { unmount } = renderNode(
      'remote-wallet',
      walletData({ isProxy: true, proxyEnabled: true, status: 'DISABLED' })
    )
    expect(screen.getByLabelText('Forwarding proxy active')).toBeInTheDocument()
    expect(screen.getByText('NWC · disabled')).toBeInTheDocument()
    unmount()

    renderNode('remote-wallet', walletData({ isProxy: true }))
    expect(screen.getByLabelText('Forwarding proxy paused')).toBeInTheDocument()
    expect(screen.getByText('NWC · active · proxy paused')).toBeInTheDocument()
  })
})

describe('CardNode', () => {
  it('shows the card by its design image', () => {
    renderNode('card', {
      label: 'Everyday card',
      designName: 'Halving 2028',
      designImage: 'https://cdn.example/halving.png',
      paired: true
    })

    expect(screen.getByText('Everyday card')).toBeInTheDocument()
    expect(screen.getByRole('img', { name: 'Halving 2028' })).toHaveAttribute(
      'src',
      'https://cdn.example/halving.png'
    )
  })

  it('falls back to the design name, then to whether the card is paired', () => {
    const { unmount } = renderNode('card', {
      label: 'Card A',
      designName: 'Halving 2028',
      designImage: null,
      paired: true
    })
    expect(screen.getByText('Halving 2028')).toBeInTheDocument()
    expect(screen.queryByRole('img')).toBeNull()
    unmount()

    const plain = { label: 'Card B', designName: null, designImage: null }
    const unpaired = renderNode('card', { ...plain, paired: false })
    expect(screen.getByText('unpaired')).toBeInTheDocument()
    unpaired.unmount()

    renderNode('card', { ...plain, paired: true })
    expect(screen.getByText('paired')).toBeInTheDocument()
  })

  it('describes an unnamed design image generically', () => {
    renderNode('card', {
      label: 'Card A',
      designName: null,
      designImage: 'https://cdn.example/x.png',
      paired: false
    })

    expect(screen.getByRole('img', { name: 'Card design' })).toBeInTheDocument()
  })
})

describe('ProxyDestinationNode', () => {
  it.each([
    [1, '1 proxy route'],
    [3, '3 proxy routes']
  ])(
    'counts %i source(s) forwarding to the destination',
    (sourceCount, text) => {
      renderNode('proxy-destination', {
        address: 'alice@example.com',
        sourceCount
      })

      expect(screen.getByText('alice@example.com')).toBeInTheDocument()
      expect(screen.getByText(text)).toBeInTheDocument()
    }
  )
})

describe('GhostWalletNode', () => {
  it('creates one LNCurl wallet: the button is locked while it is made', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => (release = resolve))
    let created = 0
    server.use(
      http.post('*/api/remote-wallets/lncurl', async () => {
        created += 1
        await gate
        return HttpResponse.json({ id: 'w9', name: 'LNCurl wallet' })
      })
    )
    renderNode('ghost-wallet', {})
    const create = screen.getByRole('button', { name: 'Create LNCurl wallet' })

    await userEvent.click(create)
    await waitFor(() => expect(create).toBeDisabled())
    await userEvent.click(create)

    release()
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('LNCurl wallet created')
    )
    expect(created).toBe(1)
    expect(create).toBeEnabled()
  })
})

describe('column and address nodes', () => {
  it('labels a column', () => {
    renderNode('header', { label: 'Remote wallets' })

    expect(screen.getByText('Remote wallets')).toBeInTheDocument()
  })

  it('shows an address in full, starred only when it is the primary one', () => {
    const { unmount } = renderNode('lightning-address', {
      username: 'alice',
      domain: 'lawallet.example',
      mode: 'ALIAS',
      isPrimary: true
    })
    expect(screen.getByText('@lawallet.example')).toBeInTheDocument()
    expect(screen.getByText('ALIAS')).toBeInTheDocument()
    expect(screen.getByLabelText('Primary')).toBeInTheDocument()
    unmount()

    renderNode('lightning-address', {
      username: 'bob',
      domain: 'lawallet.example',
      mode: 'IDLE',
      isPrimary: false
    })
    expect(screen.queryByLabelText('Primary')).toBeNull()
  })
})
