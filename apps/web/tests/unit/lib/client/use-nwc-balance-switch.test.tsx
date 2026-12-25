import { beforeEach, expect, it, vi } from 'vitest'
import { renderHook, waitFor } from '@testing-library/react'

const getBalance = vi.hoisted(() => vi.fn())
vi.mock('@getalby/sdk', () => ({
  NWCClient: class {
    getBalance = getBalance
    subscribeNotifications = async () => () => {}
    close = () => {}
  }
}))

import { useNwcBalance } from '@/lib/client/use-nwc-balance'

const [FIRST, SECOND] = ['a', 'b'].map(k => `nostr+walletconnect://${k}`)

beforeEach(() => localStorage.clear())

it('never commits a render with the balance of the previous wallet', async () => {
  getBalance.mockResolvedValueOnce({ balance: 5_000_000 })
  const seen: Array<[string, number | null]> = []
  const { result, rerender } = renderHook(
    ({ nwc }) => {
      const balance = useNwcBalance(nwc)
      seen.push([nwc, balance.sats])
      return balance
    },
    { initialProps: { nwc: FIRST } }
  )
  await waitFor(() => expect(result.current.sats).toBe(5000))

  getBalance.mockRejectedValue(new Error('no relay'))
  rerender({ nwc: SECOND })
  await waitFor(() => expect(result.current.status).toBe('disconnected'))

  // The render that React throws away still sees the old value.
  expect(seen.filter(([nwc]) => nwc === SECOND).slice(1)).not.toContainEqual([
    SECOND,
    5000
  ])
})
