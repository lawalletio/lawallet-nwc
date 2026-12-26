// @vitest-environment node
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import { http, HttpResponse } from 'msw'
import { server } from '@/tests/mocks/server'
import {
  mergeUsdtWatch,
  usdtDeposits,
  usdtPayinDto,
  watchUsdtDeposit
} from '@/lib/integrations/usdt-chain'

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
  // A first scan is sized from the clock, read after an RPC round trip: with
  // the real one, a slow machine scans further back than a test expects.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: 1_800_000_000_000 })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('scans from just before the order for USDT transfers into the address', async () => {
    const calls = polygon(1_000_000, [{ block: 999_990, usdt: 29.3 }])
    // Order placed 60s ago: 2s blocks → ~30 blocks, plus a 2 min margin.
    const watch = await watchUsdtDeposit('polygon', ADDR, Date.now() - 60_000)
    expect(watch).toEqual({
      scannedTo: 1_000_000,
      txs: [
        { id: '0xtx999990:0', hash: '0xtx999990', amount: 29.3, block: 999_990 }
      ],
      confirmations: 11,
      caughtUp: true
    })
    const logs = calls.find(c => c.method === 'eth_getLogs')!.params[0]
    expect(logs.address).toBe(USDT_POLYGON)
    // 180s / 2s = 90 blocks back.
    expect(1_000_000 - parseInt(logs.fromBlock, 16)).toBe(90)
    // Transfer(from, to, value), filtered on `to` = the deposit address.
    expect(logs.topics[2]).toBe(`0x${'0'.repeat(24)}${ADDR.slice(2)}`)
    // Its own timeout: it went past the default 5 s on a loaded machine.
  }, 20_000)

  it('resumes two minutes before the last scanned block and keeps earlier transfers', async () => {
    const calls = polygon(1_000_020, [
      { block: 999_990, usdt: 20 },
      { block: 1_000_015, usdt: 9.3 }
    ])
    const prev = {
      scannedTo: 1_000_000,
      txs: [
        { id: '0xtx999990:0', hash: '0xtx999990', amount: 20, block: 999_990 }
      ],
      confirmations: 11,
      caughtUp: true
    }
    const watch = await watchUsdtDeposit('polygon', ADDR, 0, prev)
    const logs = calls.find(c => c.method === 'eth_getLogs')!.params[0]
    expect(parseInt(logs.fromBlock, 16)).toBe(999_941)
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
      confirmations: 0,
      caughtUp: true
    })
    expect(calls.filter(c => c.method === 'eth_getLogs')).toHaveLength(4)
    expect(watch.scannedTo).toBe(919_940)
    // 80,000 blocks to go: an empty result says nothing about them.
    expect(watch.caughtUp).toBe(false)
  })

  it('has not caught up when the node is behind the last check', async () => {
    polygon(999_990, [])
    const watch = await watchUsdtDeposit('polygon', ADDR, 0, {
      scannedTo: 1_000_000,
      txs: [],
      confirmations: 0,
      caughtUp: true
    })
    expect(watch).toMatchObject({ scannedTo: 1_000_000, caughtUp: false })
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
      confirmations: 1,
      caughtUp: true
    }
    const watch = await watchUsdtDeposit('polygon', ADDR, 0, once)
    expect(watch.txs).toHaveLength(1)
    expect(watch.scannedTo).toBe(1_000_010)
    expect(watch.confirmations).toBe(6)
  })

  // The node reported block 1,000,000 before it could list its logs.
  it('finds a transfer in a block whose logs came late', async () => {
    const logs: { block: number; usdt: number }[] = []
    polygon(1_000_000, logs)
    const first = await watchUsdtDeposit('polygon', ADDR, Date.now())
    expect(first.txs).toEqual([])

    logs.push({ block: 999_999, usdt: 29.3 })
    polygon(1_000_003, logs)
    const second = await watchUsdtDeposit('polygon', ADDR, 0, first)
    const third = await watchUsdtDeposit('polygon', ADDR, 0, second)

    expect(second.txs.map(t => t.amount)).toEqual([29.3])
    expect(third.txs).toHaveLength(1)
  })

  // Anyone can send one, to any address.
  it('does not take a transfer of zero for a deposit', async () => {
    polygon(1_000_000, [{ block: 999_999, usdt: 0 }])
    const watch = await watchUsdtDeposit('polygon', ADDR, Date.now())
    expect(usdtDeposits(watch)).toEqual([])
    expect(watch.confirmations).toBe(0)
    expect(usdtPayinDto('polygon', watch)).toBeNull()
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
      usdtPayinDto('polygon', {
        scannedTo: 1,
        txs: [],
        confirmations: 0,
        caughtUp: true
      })
    ).toBeNull()
  })
})

// Two requests can check one address at once and save in any order.
describe('mergeUsdtWatch', () => {
  const tx = (block: number) => ({
    id: `0xt${block}:0`,
    hash: `0xt${block}`,
    amount: 5,
    block
  })
  const early = {
    scannedTo: 100,
    txs: [tx(90)],
    confirmations: 11,
    caughtUp: false
  }
  const late = {
    scannedTo: 200,
    txs: [tx(150)],
    confirmations: 51,
    caughtUp: true
  }

  it('keeps every transfer and the progress of the check that got further', () => {
    for (const merged of [
      mergeUsdtWatch(early, late),
      mergeUsdtWatch(late, early)
    ]) {
      expect(merged).toMatchObject({
        scannedTo: 200,
        confirmations: 51,
        caughtUp: true
      })
      expect(merged!.txs.map(t => t.block).sort()).toEqual([150, 90])
    }
  })

  it('counts a transfer both checks saw once', () => {
    expect(mergeUsdtWatch(early, { ...late, txs: [tx(90)] })!.txs).toHaveLength(
      1
    )
  })

  it('is the other one when there is only one check', () => {
    expect(mergeUsdtWatch(null, late)).toBe(late)
    expect(mergeUsdtWatch(early, undefined)).toBe(early)
    expect(mergeUsdtWatch(null, undefined)).toBeNull()
  })
})
