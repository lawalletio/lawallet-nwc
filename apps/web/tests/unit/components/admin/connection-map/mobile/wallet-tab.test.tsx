import { render, screen, waitFor, within } from '@testing-library/react'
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
import { address, card, wallet } from '@/tests/helpers/connection-map-fixtures'

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))

vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)
vi.mock('sonner', () => ({ toast }))

import { WalletTab } from '@/components/admin/connection-map/mobile/wallet-tab'
import { clearApiCache } from '@/lib/client/hooks/use-api'

const LONG_ID = '04a1b2c3d4e5f60718293a4b5c6d7e8f'

function setup(props: Partial<Parameters<typeof WalletTab>[0]> = {}) {
  const onOpenDetail = vi.fn()
  render(
    <WalletTab
      wallets={[]}
      addresses={[]}
      cards={[]}
      onOpenDetail={onOpenDetail}
      {...props}
    />
  )
  return { onOpenDetail }
}

const row = (name: RegExp) => screen.getByRole('button', { name })

beforeEach(() => {
  vi.clearAllMocks()
  clearApiCache()
  resetHarness()
  respond('get', '/api/settings', {})
})

describe('WalletTab', () => {
  it('lists each wallet with its balance and everything bound to it', async () => {
    respond('get', '/api/remote-wallets/w1/balance', { balanceSats: 2100 })
    respond('get', '/api/remote-wallets/w2/balance', { balanceSats: 0 })
    setup({
      wallets: [
        wallet({ id: 'w1', name: 'Savings', isDefault: true }),
        wallet({ id: 'w2', name: 'Tips', status: 'DISABLED' })
      ],
      addresses: [
        address({
          username: 'alice',
          mode: 'CUSTOM_NWC',
          remoteWalletId: 'w1'
        }),
        // An alias pays elsewhere: it is bound to no wallet.
        address({ username: 'shop', mode: 'ALIAS', redirect: 'shop@x.com' })
      ],
      cards: [
        card({ id: 'c1', title: 'Everyday card', remoteWalletId: 'w1' }),
        card({
          id: 'c2',
          title: null,
          remoteWalletId: 'w1',
          lightningAddress: { username: 'bob', pubkey: 'f'.repeat(64) }
        }),
        card({ id: LONG_ID, title: null, remoteWalletId: 'w1' }),
        card({ id: 'c4', title: 'Unbound card' })
      ]
    })

    const savings = row(/Savings/)
    expect(savings).toHaveTextContent('NWC · active')
    expect(within(savings).getByLabelText('Primary')).toBeInTheDocument()
    expect(await within(savings).findByText('2,100 sats')).toBeInTheDocument()
    expect(savings).toHaveTextContent('alice')
    expect(savings).toHaveTextContent('Everyday card')
    expect(savings).toHaveTextContent('bob')
    expect(savings).toHaveTextContent('04a1b2c3...5c6d7e8f')
    expect(savings).not.toHaveTextContent('shop')
    expect(savings).not.toHaveTextContent('Unbound card')

    const tips = row(/Tips/)
    expect(tips).toHaveTextContent('NWC · disabled')
    expect(tips).toHaveTextContent('Nothing bound yet.')
    expect(within(tips).queryByLabelText('Primary')).toBeNull()
  })

  it('opens the wallet that is tapped', async () => {
    respond('get', '/api/remote-wallets/w2/balance', { balanceSats: 0 })
    const { onOpenDetail } = setup({
      wallets: [wallet({ id: 'w2', name: 'Tips' })]
    })

    await userEvent.click(row(/Tips/))

    expect(onOpenDetail).toHaveBeenCalledExactlyOnceWith('w2')
  })

  it('asks no balance of a revoked wallet', async () => {
    const balances = respond('get', '/api/remote-wallets/w3/balance', {
      balanceSats: 1
    })
    setup({ wallets: [wallet({ id: 'w3', name: 'Old', status: 'REVOKED' })] })

    expect(row(/Old/)).toHaveTextContent('NWC · revoked')
    expect(screen.getByLabelText('Balance idle')).toBeInTheDocument()
    await settle()
    expect(balances).toHaveLength(0)
  })

  it('says there is no wallet, and offers none, where LNCurl is not enabled', async () => {
    setup()

    expect(screen.getByText('No remote wallets yet.')).toBeInTheDocument()
    await settle()
    expect(
      screen.queryByRole('button', { name: 'Create LNCurl wallet' })
    ).toBeNull()
  })

  it('creates a free LNCurl wallet once where the operator enabled it', async () => {
    respond('get', '/api/settings', { lncurl_enabled: 'true' })
    let release!: () => void
    const gate = new Promise<void>(resolve => (release = resolve))
    let created = 0
    server.use(
      http.post('*/api/remote-wallets/lncurl', async () => {
        created += 1
        await gate
        return HttpResponse.json(wallet({ id: 'w9', name: 'LNCurl wallet' }))
      })
    )
    setup()

    const create = await screen.findByRole('button', {
      name: 'Create LNCurl wallet'
    })
    await userEvent.click(create)
    await waitFor(() => expect(create).toBeDisabled())
    await userEvent.click(create)

    release()
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('LNCurl wallet created')
    )
    expect(created).toBe(1)
  })

  it('says why the LNCurl wallet could not be created', async () => {
    respond('get', '/api/settings', { lncurl_enabled: 'true' })
    respondError(
      'post',
      '/api/remote-wallets/lncurl',
      429,
      'LNCurl is rate limited'
    )
    setup()

    await userEvent.click(
      await screen.findByRole('button', { name: 'Create LNCurl wallet' })
    )

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('LNCurl is rate limited')
    )
    expect(toast.success).not.toHaveBeenCalled()
  })
})
