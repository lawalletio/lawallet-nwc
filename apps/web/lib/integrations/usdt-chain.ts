import type { UsdtNetwork } from '@lawallet-nwc/shared'

/**
 * Watches a USDT deposit address on chain: ERC-20 `Transfer` logs into it,
 * read over public JSON-RPC (no key). Wapu still decides when the order is
 * paid — this only lets the user see their transaction land in seconds.
 *
 * ponytail: public RPCs, no reorg handling — a dropped transaction stays
 * listed until Wapu's own status moves the order on; add an RPC env knob
 * if these endpoints start rate-limiting.
 */
const CHAINS: Record<
  UsdtNetwork,
  { rpc: string; usdt: string; blockMs: number; explorer: string }
> = {
  ethereum: {
    rpc: 'https://ethereum-rpc.publicnode.com',
    usdt: '0xdAC17F958D2ee523a2206206994597C13D831ec7',
    blockMs: 12_000,
    explorer: 'https://etherscan.io/tx/'
  },
  polygon: {
    rpc: 'https://polygon-bor-rpc.publicnode.com',
    usdt: '0xc2132D05D31c914a87C6611C10748AEb04B58e8F',
    blockMs: 2_000,
    explorer: 'https://polygonscan.com/tx/'
  },
  arbitrum: {
    // publicnode treats >100-block log ranges on Arbitrum as archive calls.
    rpc: 'https://arb1.arbitrum.io/rpc',
    usdt: '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9',
    blockMs: 250,
    explorer: 'https://arbiscan.io/tx/'
  }
}

export const isUsdtNetwork = (n?: string): n is UsdtNetwork =>
  n === 'ethereum' || n === 'polygon' || n === 'arbitrum'

const TRANSFER =
  '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'
/** USDT has 6 decimals on all three networks. */
const DECIMALS = 1e6
/** Polygon's publicnode caps eth_getLogs at 10k blocks. */
const CHUNK = 5_000
/** Per check, so a far-behind scan catches up over a few ticks. */
const MAX_CHUNKS = 4
/**
 * Start a little before the order, for clock skew, and before the last check:
 * a node can list a block's logs some time after it reports the block.
 */
const LOOKBACK_MS = 2 * 60_000
const TIMEOUT_MS = 10_000

export interface UsdtWatch {
  /** Last block scanned (inclusive). */
  scannedTo: number
  /**
   * Transfers into the address; `id` is `hash:logIndex`. Read them with
   * `usdtDeposits`: anyone can send one of zero.
   */
  txs: { id: string; hash: string; amount: number; block: number }[]
  /** Of the newest transfer, at the last check. */
  confirmations: number
  /**
   * This check reached the latest block. Only then does an empty `txs` mean
   * that nothing was sent.
   */
  caughtUp: boolean
}

async function rpc<T>(network: UsdtNetwork, method: string, params: unknown) {
  const res = await fetch(CHAINS[network].rpc, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    cache: 'no-store',
    signal: AbortSignal.timeout(TIMEOUT_MS)
  })
  const body = (await res.json()) as {
    result?: T
    error?: { message?: string }
  }
  if (!res.ok || body.error || body.result === undefined) {
    throw new Error(
      `${network} RPC ${method}: ${body.error?.message ?? `HTTP ${res.status}`}`
    )
  }
  return body.result
}

const hex = (n: number) => `0x${n.toString(16)}`

/**
 * Picks up where `prev` stopped (or just before `sinceMs` on the first
 * check) and returns the updated watch. Throws on RPC failure; the caller
 * keeps the previous watch.
 */
export async function watchUsdtDeposit(
  network: UsdtNetwork,
  address: string,
  sinceMs: number,
  prev?: UsdtWatch | null
): Promise<UsdtWatch> {
  const chain = CHAINS[network]
  const latest = parseInt(await rpc<string>(network, 'eth_blockNumber', []), 16)
  const from = Math.max(
    0,
    prev
      ? prev.scannedTo + 1 - Math.ceil(LOOKBACK_MS / chain.blockMs)
      : latest - Math.ceil((Date.now() - sinceMs + LOOKBACK_MS) / chain.blockMs)
  )
  const to = Math.min(latest, from + CHUNK * MAX_CHUNKS - 1)
  const txs = [...(prev?.txs ?? [])]
  const to32 = `0x${address.slice(2).toLowerCase().padStart(64, '0')}`
  for (let start = from; start <= to; start += CHUNK) {
    const logs = await rpc<
      {
        transactionHash: string
        logIndex: string
        blockNumber: string
        data: string
      }[]
    >(network, 'eth_getLogs', [
      {
        address: chain.usdt,
        fromBlock: hex(start),
        toBlock: hex(Math.min(to, start + CHUNK - 1)),
        topics: [TRANSFER, null, to32]
      }
    ])
    for (const l of logs) {
      const id = `${l.transactionHash}:${parseInt(l.logIndex, 16)}`
      if (txs.some(t => t.id === id)) continue
      txs.push({
        id,
        hash: l.transactionHash,
        amount: Number(BigInt(l.data)) / DECIMALS,
        block: parseInt(l.blockNumber, 16)
      })
    }
  }
  const deposits = usdtDeposits({ txs })
  const newest = Math.max(0, ...deposits.map(t => t.block))
  return {
    scannedTo: Math.max(to, prev?.scannedTo ?? 0),
    txs,
    confirmations: deposits.length ? Math.max(0, latest - newest + 1) : 0,
    // A node behind the last check has not seen the newest blocks.
    caughtUp: to >= latest && latest >= (prev?.scannedTo ?? 0)
  }
}

/** The transfers that carry USDT. */
export const usdtDeposits = (
  watch: Pick<UsdtWatch, 'txs'> | null | undefined
) => watch?.txs.filter(t => t.amount > 0) ?? []

/** Two checks of one address, in any order: no transfer seen is ever lost. */
export function mergeUsdtWatch(
  a: UsdtWatch | null | undefined,
  b: UsdtWatch | null | undefined
): UsdtWatch | null {
  if (!a || !b) return a ?? b ?? null
  const [older, newer] = a.scannedTo > b.scannedTo ? [b, a] : [a, b]
  return {
    ...newer,
    txs: [
      ...newer.txs,
      ...older.txs.filter(t => !newer.txs.some(n => n.id === t.id))
    ],
    confirmations: newer.confirmations || older.confirmations
  }
}

/** What the UI shows: total received, newest transaction, confirmations. */
export function usdtPayinDto(
  network: UsdtNetwork,
  watch: UsdtWatch | null | undefined
) {
  const deposits = usdtDeposits(watch)
  if (!watch || !deposits.length) return null
  const newest = deposits.reduce((a, b) => (b.block > a.block ? b : a))
  return {
    hash: newest.hash,
    amountUsdt:
      Math.round(deposits.reduce((s, t) => s + t.amount, 0) * DECIMALS) /
      DECIMALS,
    confirmations: watch.confirmations,
    explorerUrl: CHAINS[network].explorer + newest.hash
  }
}
