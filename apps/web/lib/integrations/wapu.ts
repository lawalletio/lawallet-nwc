import { ServiceUnavailableError, ValidationError } from '@/types/server/errors'
import type { UsdtNetwork } from '@lawallet-nwc/shared'
import type { SwapProvider } from './swap-provider'
import { normalizeSwapStatus } from './swap-provider'
import { isUsdtNetwork } from './usdt-chain'
import { createLogger } from '@/lib/logger'

const log = createLogger({ module: 'integrations:wapu' })

/**
 * Wapu client, ported from gorilla-bank `lib/wapu.ts` + `lib/swaps.ts`.
 *
 * Off-ramp (direct-fiat, Lightning-funded), `x-api-key` auth:
 *   0. GET  /transactions/direct-fiat/quote → read-only preview, not locked
 *      (sats only; USDT previews go through POST /transactions/tentative-amount)
 *   1. POST /transactions/direct-fiat/tentatives → frozen price (tentative_id)
 *   2. POST /transactions/direct-fiat/tentatives/{id}/funding → BOLT11 for
 *      exactly the tentative's `total_amount_sats`
 *
 * USDT pay-in: the same order with `funding_method: 'USDT'` and an EVM
 * `network` returns a deposit address instead of a BOLT11. Wapu wires the
 * pesos on its own once the USDT lands — there is nothing for us to trigger.
 * Networks per Wapu's CLI (direct-payment): ETHEREUM, POLYGON, ARBITRUM.
 * Seen on a real order (2026-12-09): `/funding` returns the deposit address
 * as `address_destination`, and `total_amount_usdt` = `funding_amount_usdt`
 * (pesos at the rate) + `fee_amount_usdt`. An order without a valid address
 * or that total is refused, never shown half-built.
 */

const BASE = 'https://be-prod.wapu.app'
const TIMEOUT_MS = 15_000
export const WAPU_MIN_ARS = 10_000
/** Fees differ per type: the quote and the order must use the same one. */
const TRANSFER_TYPE = 'fast_fiat_transfer'

type Json = Record<string, unknown>

function num(v: unknown): number | undefined {
  const n = Number(v)
  return Number.isFinite(n) ? n : undefined
}

function pick<T = unknown>(o: Json, keys: string[]): T | undefined {
  for (const k of keys) if (o[k] != null) return o[k] as T
  return undefined
}

async function wapuFetch(
  apiKey: string,
  path: string,
  init?: { method: 'GET' | 'POST'; body?: Json }
): Promise<Json | Json[]> {
  const res = await fetch(`${BASE}${path}`, {
    method: init?.method ?? 'GET',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      'x-api-key': apiKey
    },
    body: init?.body ? JSON.stringify(init.body) : undefined,
    cache: 'no-store',
    signal: AbortSignal.timeout(TIMEOUT_MS)
  })
  const text = await res.text()
  let data: Json = {}
  let isJson = true
  try {
    data = text ? (JSON.parse(text) as Json) : {}
  } catch {
    isJson = false
  }
  if (!res.ok || (typeof data.error === 'string' && data.error)) {
    if (
      !isJson &&
      res.headers.get('x-cache')?.toLowerCase().includes('cloudfront')
    ) {
      throw new ServiceUnavailableError(
        `Wapu’s firewall blocked this server’s IP (HTTP ${res.status}); ask Wapu to allowlist it`
      )
    }
    const msg =
      (data.error as string) ||
      (data.message as string) ||
      (data.detail as string) ||
      `HTTP ${res.status}`
    if (res.status >= 400 && res.status < 500 && res.status !== 401) {
      throw new ValidationError(`Wapu: ${msg}`)
    }
    throw new ServiceUnavailableError(`Wapu: ${msg}`)
  }
  return data
}

/**
 * `total_amount_sats` is the exact invoice amount, Wapu fee included (not
 * Lightning routing fees). Shown as-is; never rebuilt from rates.
 */
async function quote(apiKey: string, amountArs: number) {
  const qs = new URLSearchParams({
    amount_ars: String(amountArs),
    type: TRANSFER_TYPE,
    funding_currency: 'SAT'
  })
  const d = (await wapuFetch(
    apiKey,
    `/transactions/direct-fiat/quote?${qs}`
  )) as Json
  const sats = num(d.total_amount_sats)
  if (sats == null || sats <= 0) {
    throw new ServiceUnavailableError('Wapu returned no quote')
  }
  return {
    // Effective rate the user gets, fee included.
    arsPerBtc: (amountArs / sats) * 1e8,
    sats: Math.ceil(sats),
    minArs: WAPU_MIN_ARS
  }
}

/**
 * Fee-included USDT Wapu would take to wire `amountArs` pesos. The
 * direct-fiat quote rejects USDT ("Unsupported network", with or without a
 * network), so this uses the cost preview wapu-cli calls `tentative-amount`:
 * `{ usdt_amount, fee, total_amount, exchange_rate }` — `total_amount` is
 * fee-included. The order's own amount stays the authoritative figure.
 */
export async function quoteUsdt(apiKey: string, amountArs: number) {
  const d = (await wapuFetch(apiKey, '/transactions/tentative-amount', {
    method: 'POST',
    body: {
      amount: amountArs,
      currency_payment: 'ARS',
      currency_taken: 'USDT',
      type: TRANSFER_TYPE
    }
  })) as Json
  const usdt = usdtAmount(d)
  if (usdt == null) throw new ServiceUnavailableError('Wapu returned no quote')
  return { usdt, arsPerUsdt: amountArs / usdt, minArs: WAPU_MIN_ARS }
}

/** The USDT total on a Wapu quote/order, verbatim (never rebuilt). */
function usdtAmount(o: Json): number | undefined {
  const n = num(
    pick(o, [
      'total_amount_usdt',
      'funding_amount_usdt',
      'total_amount',
      'funding_amount',
      'amount_usdt'
    ])
  )
  return n != null && n > 0 ? n : undefined
}

/**
 * Field names and types of a Wapu response, without its text: numbers keep
 * their value (amounts), strings only their length, so no alias or name
 * leaks. e.g. `{uuid:str36,total_amount:7.13,funding:{address:str42}}`.
 */
export function shapeOf(v: unknown, depth = 0): string {
  if (Array.isArray(v)) return `[${v.length ? shapeOf(v[0], depth + 1) : ''}]`
  if (v && typeof v === 'object') {
    if (depth > 3) return '{…}'
    return `{${Object.entries(v)
      .map(([k, x]) => `${k}:${shapeOf(x, depth + 1)}`)
      .join(',')}}`
  }
  if (typeof v === 'string') return `str${v.length}`
  return String(v)
}

const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/

/**
 * Wapu timestamps: transactions use naive "YYYY-MM-DD HH:mm:ss" in Argentina
 * time; tentatives use ISO 8601 UTC ("…Z").
 */
export function artToMs(s: unknown): number | null {
  if (typeof s !== 'string' || !s) return null
  const iso = s.replace(' ', 'T')
  const t = Date.parse(/(Z|[+-]\d\d:?\d\d)$/i.test(iso) ? iso : `${iso}-03:00`)
  return Number.isNaN(t) ? null : t
}

function artToDate(s: unknown): Date | null {
  const ms = artToMs(s)
  return ms == null ? null : new Date(ms)
}

export interface WapuTx {
  transactionId: string
  type: string
  status: string
  paymentAmount: number
  paymentCurrency: string
  createdAt: string | null
  expiresAt: string | null
  receiptImageUrl: string | null
}

/**
 * A payout yields two Wapu transactions (Lightning `deposit` + the
 * `fiat_transfer`) that Wapu does not link. Match the transfer by its known
 * id, else by ARS amount (±0.1%) and the creation time closest to the swap,
 * skipping transfers another swap already claimed.
 */
export function matchFiatTransfer(
  txs: WapuTx[],
  swap: { externalId: string; amountArs: number; createdAt: Date },
  taken: ReadonlySet<string>
): WapuTx | null {
  const byId = txs.find(
    t => t.transactionId === swap.externalId && /fiat/i.test(t.type)
  )
  if (byId) return byId
  const swapMs = swap.createdAt.getTime()
  const tol = Math.max(1, swap.amountArs * 0.001)
  return (
    txs
      .filter(
        t =>
          /fiat_transfer/i.test(t.type) &&
          t.paymentCurrency === 'ARS' &&
          !taken.has(t.transactionId) &&
          Math.abs(t.paymentAmount - swap.amountArs) <= tol
      )
      .map(t => ({ t, ms: artToMs(t.createdAt) }))
      .filter(({ ms }) => ms == null || ms >= swapMs - 15 * 60_000)
      .sort(
        (a, b) =>
          Math.abs((a.ms ?? swapMs) - swapMs) -
          Math.abs((b.ms ?? swapMs) - swapMs)
      )[0]?.t ?? null
  )
}

/**
 * The deposit states that say nobody has paid: an open one, seen on real
 * orders, or one that ended without a payment. Any other state is unknown.
 */
const DEPOSIT_UNPAID = /^(created|pending|funding_issued|cancell?ed|expired)$/i

async function listTransactions(apiKey: string): Promise<WapuTx[]> {
  const d = await wapuFetch(apiKey, '/transactions/my_transactions')
  const arr = Array.isArray(d) ? d : ((d.transactions as Json[]) ?? [])
  return arr.map(t => ({
    transactionId: String(t.transaction_id ?? ''),
    type: String(t.type ?? ''),
    status: String(t.status ?? ''),
    paymentAmount: Number(t.payment_amount ?? 0),
    paymentCurrency: String(t.payment_currency ?? ''),
    createdAt: (t.created_at as string) ?? null,
    expiresAt: (t.expires_at as string) ?? null,
    receiptImageUrl: (t.receipt_image_url as string) ?? null
  }))
}

/**
 * The order (tentative) behind a funding deposit. Its `expires_at` is the
 * real payment deadline (~15 min) — the invoice itself lives far longer, and
 * Wapu leaves the deposit's own `expires_at` null and the status at
 * FUNDING_ISSUED after the deadline passes.
 */
async function findTentative(
  apiKey: string,
  fundingId: string
): Promise<Json | undefined> {
  // ponytail: Wapu has no lookup by funding id; this lists every tentative.
  const d = (await wapuFetch(
    apiKey,
    '/transactions/direct-fiat/tentatives'
  )) as Json
  return ((d.tentatives as Json[]) ?? []).find(
    t => t.funding_transaction_id === fundingId
  )
}

export function wapuProvider(
  apiKey: string,
  /** Fiat-transfer ids already matched to other swaps. */
  takenIds: () => Promise<ReadonlySet<string>> = async () => new Set()
): SwapProvider {
  return {
    quote: amountArs => quote(apiKey, amountArs),

    async createSell({ amountArs, destination, holderName, network }) {
      if (amountArs < WAPU_MIN_ARS) {
        throw new ValidationError(`Wapu minimum is ARS ${WAPU_MIN_ARS}`)
      }
      if (network === 'bitcoin') {
        throw new ValidationError('Wapu has no on-chain Bitcoin pay-in')
      }
      const usdt = isUsdtNetwork(network)
      const tentative = (await wapuFetch(
        apiKey,
        '/transactions/direct-fiat/tentatives',
        {
          method: 'POST',
          body: {
            amount_ars: amountArs,
            type: TRANSFER_TYPE,
            alias: destination,
            receiver_name: holderName ?? '',
            funding_method: usdt ? 'USDT' : 'LIGHTNING',
            network: usdt ? network.toUpperCase() : 'LIGHTNING'
          }
        }
      )) as Json
      const id = pick<string>(tentative, ['tentative_id', 'uuid', 'id'])
      if (!id) throw new ServiceUnavailableError('Wapu returned no order id')

      const funding = (await wapuFetch(
        apiKey,
        `/transactions/direct-fiat/tentatives/${encodeURIComponent(id)}/funding`,
        { method: 'POST', body: {} }
      )) as Json
      const base = {
        externalId:
          pick<string>(funding, [
            'funding_transaction_id',
            'deposit_transaction_id',
            'transaction_id'
          ]) ?? id,
        providerStatus: pick<string>(funding, ['status']) ?? 'Pending',
        // Wapu's order deadline (on the tentative; /funding omits it);
        // createSwap keeps the earlier of this and the invoice expiry.
        expiresAt:
          artToDate(pick(funding, ['expires_at', 'expiration_date'])) ??
          artToDate(tentative.expires_at)
      }

      if (usdt) {
        const address = pick<string>(funding, ['address_destination'])
        // Fee-included total from the tentative's frozen price. Never
        // funding_amount_usdt: it leaves out Wapu's fee, so it underpays.
        const amountUsdt =
          num(tentative.total_amount_usdt) ?? num(funding.total_amount_usdt)
        if (
          !address ||
          !EVM_ADDRESS.test(address) ||
          !amountUsdt ||
          amountUsdt <= 0
        ) {
          // Wapu's reply is undocumented: log its shape (no text) so a
          // renamed field can be fixed from the log.
          log.warn(
            `wapu.usdt_order_shape tentative=${shapeOf(tentative)} funding=${shapeOf(funding)}`
          )
          throw new ServiceUnavailableError(
            'Wapu order came back without a USDT deposit address or amount'
          )
        }
        return { ...base, payinAddress: address, amountUsdt, amountSats: 0 }
      }

      const bolt11 = pick<string>(funding, [
        'lightning_pr',
        'lnurl_pr_invoice',
        'bolt11',
        'payment_request'
      ])
      if (!bolt11) {
        throw new ServiceUnavailableError(
          'Wapu order came back without an invoice'
        )
      }
      return {
        ...base,
        bolt11,
        // The tentative's frozen price is the binding amount.
        amountSats:
          num(tentative.total_amount_sats) ??
          num(pick(funding, ['total_amount_sats', 'funding_amount_sat'])) ??
          0
      }
    },

    async status(swap) {
      const [txs, taken, tentative] = await Promise.all([
        listTransactions(apiKey),
        takenIds(),
        findTentative(apiKey, swap.externalId)
      ])
      // The order's deposit (our externalId, Lightning or USDT) tells paid /
      // still open / dropped, and carries the deadline.
      const deposit = txs.find(
        t => t.transactionId === swap.externalId && /deposit/i.test(t.type)
      )
      const state = deposit && normalizeSwapStatus(deposit.status)
      const unpaid = !!deposit && DEPOSIT_UNPAID.test(deposit.status.trim())
      // Once Wapu executes the order it names the bank transfer; before that
      // (or if it doesn't), fall back to matching by amount and time. An order
      // nobody has paid has no transfer.
      const executedId = tentative?.executed_transaction_id
      const match =
        (typeof executedId === 'string' &&
          txs.find(t => t.transactionId === executedId)) ||
        (unpaid ? null : matchFiatTransfer(txs, swap, taken))
      if (match) {
        return {
          status: normalizeSwapStatus(match.status),
          providerStatus: match.status,
          externalId: match.transactionId,
          receiptUrl: match.receiptImageUrl,
          paid: true,
          paidByMatch:
            match.transactionId !== executedId &&
            match.transactionId !== swap.externalId &&
            state !== 'COMPLETED'
        }
      }
      const expiresAt =
        artToDate(tentative?.expires_at) ?? artToDate(deposit?.expiresAt)
      if (state === 'COMPLETED') {
        return {
          status: 'PENDING',
          providerStatus: isUsdtNetwork(swap.network)
            ? 'USDT received'
            : 'Sats received',
          paid: true,
          expiresAt
        }
      }
      // An executed order was paid, whatever an older list says of its deposit.
      if (!unpaid || executedId) {
        return {
          status: 'PENDING',
          providerStatus: deposit?.status || 'Unknown',
          payin: 'unknown',
          expiresAt
        }
      }
      if (state !== 'PENDING') {
        // An unpaid deposit that ended moved no funds.
        return { status: 'EXPIRED', providerStatus: deposit.status, expiresAt }
      }
      return {
        status: 'PENDING',
        providerStatus: 'Awaiting transfer',
        expiresAt
      }
    },

    async test() {
      const q = await quote(apiKey, WAPU_MIN_ARS)
      return `Connected — 1 sat ≈ ARS ${(q.arsPerBtc / 1e8).toFixed(4)}`
    }
  }
}
