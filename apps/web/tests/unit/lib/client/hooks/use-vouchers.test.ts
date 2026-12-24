import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  resetHarness,
  respond,
  respondError
} from '@/tests/helpers/client-hooks'

vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)

import { clearApiCache } from '@/lib/client/hooks/use-api'
import {
  useVoucher,
  useVoucherMutations,
  useVouchers
} from '@/lib/client/hooks/use-vouchers'

const LIST = '/api/wallet/vouchers'
const ONE = `${LIST}/voucher-1`
const row = (status: string) => ({ id: 'voucher-1', status })

beforeEach(() => {
  clearApiCache()
  resetHarness()
})

describe('sending a voucher', () => {
  const setup = async () => {
    respond('get', LIST, [row('MINTED')])
    respond('get', ONE, row('MINTED'))
    const { result } = renderHook(() => ({
      list: useVouchers(),
      one: useVoucher('voucher-1'),
      ...useVoucherMutations()
    }))
    await waitFor(() => expect(result.current.one.data?.status).toBe('MINTED'))
    await waitFor(() => expect(result.current.list.data).toHaveLength(1))
    return result
  }

  // No server event reaches this page: it may be connected to another process.
  it('reads the voucher again when the send fails', async () => {
    const result = await setup()
    respondError('post', `${ONE}/send`, 503)
    respond('get', LIST, [row('TRANSFER_PENDING')])
    respond('get', ONE, row('TRANSFER_PENDING'))

    await act(async () => {
      await expect(
        result.current.sendVoucher('voucher-1', { address: 'a@b.example' })
      ).rejects.toMatchObject({ status: 503 })
    })

    await waitFor(() =>
      expect(result.current.one.data?.status).toBe('TRANSFER_PENDING')
    )
    await waitFor(() =>
      expect(result.current.list.data?.[0].status).toBe('TRANSFER_PENDING')
    )
  })

  it('reads the voucher again when it was sent', async () => {
    const result = await setup()
    respond('post', `${ONE}/send`, { voucher: row('TRANSFERRED') })
    respond('get', ONE, row('TRANSFERRED'))

    await act(async () => {
      await result.current.sendVoucher('voucher-1', { address: 'a@b.example' })
    })

    await waitFor(() =>
      expect(result.current.one.data?.status).toBe('TRANSFERRED')
    )
  })
})
