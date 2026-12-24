// @vitest-environment node
import { afterEach, describe, it, expect, vi } from 'vitest'
import { http, HttpResponse } from 'msw'
import { server } from '@/tests/mocks/server'
import { usdtPayinDto, watchUsdtDeposit } from '@/lib/integrations/usdt-chain'

const POLYGON = 'https://polygon-bor-rpc.publicnode.com'
const ADDR = '0x' + 'a1b2c3d4e5'.repeat(4)
const USDT_POLYGON = '0xc2132D05D31c914a87C6611C10748AEb04B58e8F'

type Call = { method: string; params: any[] }

/** A Polygon node at block `latest` holding `logs` (by block number). */
function polygon(latest: number, logs: { block: number; usdt: number }[]) {
  const calls: Call[] = []
  server.use(
    http.post(POLYGON, async ({ request }) => {
      const { method, params } = (await request.json()) as Call
      calls.push({ method, params })
      if (method === 'eth_blockNumber') {
        return HttpResponse.json({ result: `0x${latest.toString(16)}` })
      }
      const { fromBlock, toBlock } = params[0]
      const result = logs
        .filter(
          l =>
            l.block >= parseInt(fromBlock, 16) &&
            l.block <= parseInt(toBlock, 16)
        )
        .map((l, i) => ({
          transactionHash: `0xtx${l.block}`,
          logIndex: `0x${i.toString(16)}`,
          blockNumber: `0x${l.block.toString(16)}`,
          data: `0x${BigInt(Math.round(l.usdt * 1e6))
            .toString(16)
            .padStart(64, '0')}`
        }))
      return HttpResponse.json({ result })
    })
  )
  return calls
}

describe('watchUsdtDeposit', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('scans from just before the order for USDT transfers into the address', async () => {
    // The window is computed from the clock after an RPC round trip: freeze
    // it, or a slow machine scans further back than the test expects.
    vi.useFakeTimers({ toFake: ['Date'] })
    const calls = polygon(1_000_000, [{ block: 999_990, usdt: 29.3 }])
    // Order placed 60s ago: 2s blocks → ~30 blocks, plus a 2 min margin.
    const watch = await watchUsdtDeposit('polygon', ADDR, Date.now() - 60_000)
    expect(watch).toEqual({
      scannedTo: 1_000_000,
      txs: [
        { id: '0xtx999990:0', hash: '0xtx999990', amount: 29.3, block: 999_990 }
      ],
      confirmations: 11
    })
    const logs = calls.find(c => c.method === 'eth_getLogs')!.params[0]
    expect(logs.address).toBe(USDT_POLYGON)
    // 180s / 2s = 90 blocks back.
    expect(1_000_000 - parseInt(logs.fromBlock, 16)).toBe(90)
    // Transfer(from, to, value), filtered on `to` = the deposit address.
    expect(logs.topics[2]).toBe(`0x${'0'.repeat(24)}${ADDR.slice(2)}`)
    // Its own timeout: it went past the default 5 s on a loaded machine.
  }, 20_000)

  it('resumes after the last scanned block and keeps earlier transfers', async () => {
    const calls = polygon(1_000_020, [
      { block: 999_990, usdt: 20 },
      { block: 1_000_015, usdt: 9.3 }
    ])
    const prev = {
      scannedTo: 1_000_000,
      txs: [
        { id: '0xtx999990:0', hash: '0xtx999990', amount: 20, block: 999_990 }
      ],
      confirmations: 11
    }
    const watch = await watchUsdtDeposit('polygon', ADDR, 0, prev)
    const logs = calls.find(c => c.method === 'eth_getLogs')!.params[0]
    expect(parseInt(logs.fromBlock, 16)).toBe(1_000_001)
    expect(watch.txs.map(t => t.amount)).toEqual([20, 9.3])
    expect(watch.confirmations).toBe(6)
    expect(usdtPayinDto('polygon', watch)).toEqual({
      hash: '0xtx1000015',
      amountUsdt: 29.3,
      confirmations: 6,
      explorerUrl: 'https://polygonscan.com/tx/0xtx1000015'
    })
  })

  it('caps one check to 4 chunks of 5,000 blocks', async () => {
    const calls = polygon(1_000_000, [])
    const watch = await watchUsdtDeposit('polygon', ADDR, 0, {
      scannedTo: 900_000,
      txs: [],
      confirmations: 0
    })
    expect(calls.filter(c => c.method === 'eth_getLogs')).toHaveLength(4)
    expect(watch.scannedTo).toBe(920_000)
  })

  it('throws on an RPC error so the caller keeps the old watch', async () => {
    server.use(
      http.post(POLYGON, () =>
        HttpResponse.json({ error: { message: 'rate limited' } })
      )
    )
    await expect(watchUsdtDeposit('polygon', ADDR, 0)).rejects.toThrow(
      /rate limited/
    )
  })

  it('does not count a transfer twice when a range is scanned again', async () => {
    polygon(1_000_010, [{ block: 1_000_005, usdt: 29.3 }])
    const once = {
      scannedTo: 1_000_004,
      txs: [
        {
          id: '0xtx1000005:0',
          hash: '0xtx1000005',
          amount: 29.3,
          block: 1_000_005
        }
      ],
      confirmations: 1
    }
    const watch = await watchUsdtDeposit('polygon', ADDR, 0, once)
    expect(watch.txs).toHaveLength(1)
    expect(watch.scannedTo).toBe(1_000_010)
    expect(watch.confirmations).toBe(6)
  })

  it('throws on an HTTP error from the node', async () => {
    server.use(http.post(POLYGON, () => HttpResponse.json({}, { status: 502 })))
    await expect(watchUsdtDeposit('polygon', ADDR, 0)).rejects.toThrow(
      /HTTP 502/
    )
  })

  it('shows nothing until a transfer lands', () => {
    expect(usdtPayinDto('polygon', null)).toBeNull()
    expect(
      usdtPayinDto('polygon', { scannedTo: 1, txs: [], confirmations: 0 })
    ).toBeNull()
  })
})
