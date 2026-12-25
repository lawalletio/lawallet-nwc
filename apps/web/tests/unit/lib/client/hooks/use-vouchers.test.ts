import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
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

import { clearApiCache } from '@/lib/client/hooks/use-api'
import {
  useVoucher,
  useVoucherMutations,
  useVouchers,
  useVoucherSettings
} from '@/lib/client/hooks/use-vouchers'

const LIST = '/api/wallet/vouchers'
const SETTINGS = '/api/wallet/vouchers/settings'
const VOUCHER = { id: 'v1', name: 'Free coffee', status: 'MINTED' }

const ONE = `${LIST}/voucher-1`
const row = (status: string) => ({ id: 'voucher-1', status })

beforeEach(() => {
  clearApiCache()
  resetHarness()
})

describe('voucher reads', () => {
  it("exposes the caller's vouchers after loading them with the session token", async () => {
    const seen = respond('get', LIST, [VOUCHER])

    const { result } = renderHook(() => useVouchers())

    expect(result.current.loading).toBe(true)
    await waitFor(() => expect(result.current.data).toEqual([VOUCHER]))
    expect(result.current).toMatchObject({ loading: false, error: null })
    expect(seen).toEqual([
      { method: 'GET', path: LIST, body: null, authorization: `Bearer ${JWT}` }
    ])
  })

  it('sends the status filter as a query parameter', async () => {
    const seen = respond('get', LIST, [])

    const { result } = renderHook(() => useVouchers('CLAIMED'))

    await waitFor(() => expect(result.current.data).toEqual([]))
    expect(seen.map(r => r.path)).toEqual([`${LIST}?status=CLAIMED`])
  })

  it('loads one voucher under its URL-encoded id, and nothing without an id', async () => {
    const seen = respond('get', `${LIST}/:id`, VOUCHER)

    const { result } = renderHook(() => ({
      one: useVoucher('v/1'),
      none: useVoucher(null)
    }))

    await waitFor(() => expect(result.current.one.data).toEqual(VOUCHER))
    expect(result.current.none).toMatchObject({ data: null, loading: false })
    expect(seen.map(r => r.path)).toEqual([`${LIST}/v%2F1`])
  })

  it('loads the deposit policy of the caller', async () => {
    const settings = { policy: 'ALLOWLIST', allowVouchers: true, allowlist: [] }
    respond('get', SETTINGS, settings)

    const { result } = renderHook(() => useVoucherSettings())

    await waitFor(() => expect(result.current.data).toEqual(settings))
  })
})

describe('useVoucherMutations', () => {
  type Mutations = ReturnType<typeof useVoucherMutations>

  it.each<
    [
      string,
      (m: Mutations) => Promise<unknown>,
      'post' | 'delete',
      string,
      unknown
    ]
  >([
    [
      'refreshVoucher posts to the refresh endpoint without a body',
      m => m.refreshVoucher('v/1'),
      'post',
      `${LIST}/v%2F1/refresh`,
      null
    ],
    [
      'sendVoucher posts the destination address and comment',
      m => m.sendVoucher('v/1', { address: 'bob@other.test', comment: 'hi' }),
      'post',
      `${LIST}/v%2F1/send`,
      { address: 'bob@other.test', comment: 'hi' }
    ],
    [
      'deleteVoucher deletes the voucher',
      m => m.deleteVoucher('v/1'),
      'delete',
      `${LIST}/v%2F1`,
      null
    ]
  ])(
    '%s and the voucher lists (filtered ones too) refetch',
    async (_name, call, method, path, body) => {
      const list = respond('get', LIST, [VOUCHER])
      const writes = respond(method, path.replace('v%2F1', ':id'), {
        voucher: VOUCHER
      })
      const { result } = renderHook(() => ({
        all: useVouchers(),
        minted: useVouchers('MINTED'),
        mutations: useVoucherMutations()
      }))
      await waitFor(() => expect(list).toHaveLength(2))

      await act(async () => {
        await call(result.current.mutations)
      })

      expect(writes).toEqual([
        {
          method: method.toUpperCase(),
          path,
          body,
          authorization: `Bearer ${JWT}`
        }
      ])
      await waitFor(() => expect(list).toHaveLength(4))
      expect(result.current.mutations).toMatchObject({
        refreshing: false,
        sending: false,
        deleting: false
      })
    }
  )

  it('returns the refreshed voucher and whether the service was actually polled', async () => {
    const answer = { voucher: { ...VOUCHER, status: 'CLAIMED' }, checked: true }
    respond('post', `${LIST}/v1/refresh`, answer)
    const { result } = renderHook(() => useVoucherMutations())

    let returned: unknown
    await act(async () => {
      returned = await result.current.refreshVoucher('v1')
    })

    expect(returned).toEqual(answer)
  })

  it('saves the deposit policy and the mounted settings show what the server stored', async () => {
    const before = { policy: 'ANYONE', allowVouchers: false, allowlist: [] }
    const after = {
      policy: 'ALLOWLIST',
      allowVouchers: true,
      allowlist: [{ pubkey: 'ab', npub: 'npub1ab' }]
    }
    const reads = respond('get', SETTINGS, requests =>
      requests.length === 1 ? before : after
    )
    const puts = respond('put', SETTINGS, after)
    const { result } = renderHook(() => ({
      settings: useVoucherSettings(),
      mutations: useVoucherMutations()
    }))
    await waitFor(() => expect(result.current.settings.data).toEqual(before))

    const input = {
      policy: 'ALLOWLIST' as const,
      allowVouchers: true,
      allowlist: ['npub1ab']
    }
    let returned: unknown
    await act(async () => {
      returned = await result.current.mutations.saveVoucherSettings(input)
    })

    expect(returned).toEqual(after)
    expect(puts).toMatchObject([{ method: 'PUT', path: SETTINGS, body: input }])
    await waitFor(() => expect(result.current.settings.data).toEqual(after))
    expect(reads).toHaveLength(2)
    expect(result.current.mutations.savingSettings).toBe(false)
  })

  it.each<
    [
      string,
      (m: Mutations) => Promise<unknown>,
      'post' | 'put' | 'delete',
      string
    ]
  >([
    [
      'refreshVoucher',
      m => m.refreshVoucher('v1'),
      'post',
      `${LIST}/v1/refresh`
    ],
    ['deleteVoucher', m => m.deleteVoucher('v1'), 'delete', `${LIST}/v1`],
    [
      'saveVoucherSettings',
      m =>
        m.saveVoucherSettings({
          policy: 'ANYONE',
          allowVouchers: true,
          allowlist: []
        }),
      'put',
      SETTINGS
    ]
  ])(
    "%s rejects with the server's message and leaves the list and the settings as they were",
    async (_name, call, method, path) => {
      const list = respond('get', LIST, [VOUCHER])
      const settings = respond('get', SETTINGS, { policy: 'ANYONE' })
      respondError(method, path, 422, 'The recipient does not take vouchers')
      const { result } = renderHook(() => ({
        list: useVouchers(),
        settings: useVoucherSettings(),
        mutations: useVoucherMutations()
      }))
      await waitFor(() => {
        expect(result.current.list.data).toEqual([VOUCHER])
        expect(result.current.settings.data).toEqual({ policy: 'ANYONE' })
      })

      let failure: unknown
      await act(async () => {
        failure = await call(result.current.mutations).catch(e => e)
      })
      await settle()

      expect(failure).toMatchObject({
        status: 422,
        message: 'The recipient does not take vouchers'
      })
      expect(result.current.mutations).toMatchObject({
        refreshing: false,
        sending: false,
        deleting: false,
        savingSettings: false
      })
      expect(result.current.list.data).toEqual([VOUCHER])
      expect(list).toHaveLength(1)
      expect(settings).toHaveLength(1)
    }
  )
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
