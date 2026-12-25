'use client'

import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js'

const PREFIX = 'lawallet-unresolved-payment:'
/** One key per invoice that was paid, with the date to forget it. */
const PAID_PREFIX = 'lawallet-paid-invoice:'

/**
 * How long after its expiry an invoice can still be paid by a request sent
 * before it. The server waits as long for a cash-out order.
 */
const EXPIRY_MARGIN_MS = 3600_000

/**
 * How long a record that warns of nothing is kept after that: without it, an
 * old failure would pass for the answer about a new attempt at the invoice. A
 * paid invoice is remembered as long.
 */
const KEEP_MS = 30 * 24 * 3600_000

/** Whose payment it is, where it goes and what pays it. */
export interface PaymentContext {
  /** Pubkey of the account. */
  account: string
  /** A Lightning Address, a bank account… One spelling per destination. */
  destination: string
  walletId: string | null
  /** The cash-out order the payment is for. */
  orderId?: string
}

/**
 * An invoice that was handed to a wallet. It holds no secret, and the
 * destination only as a digest: it outlives the session.
 */
export interface UnresolvedPayment {
  /** Payment hash, or the invoice when it cannot be read. */
  id: string
  account: string
  to: string
  walletId: string | null
  orderId?: string
  amountSats: number | null
  /** Both in unix ms. */
  expiresAt: number | null
  /** The latest attempt. */
  sentAt: number
  /** Every attempt that has no outcome yet, from any tab. */
  attempts: string[]
  /** Those the wallet answered with an error, which is not yet proof. */
  rejected: string[]
  /**
   * Dates of the failures already accounted for: the wallet may answer with one
   * of them while a later attempt is in flight. Null for one without a date.
   */
  failures: (number | null)[]
  /** The user went on and paid this destination: warn about this invoice only. */
  passed?: boolean
}

// What storage could not take (disabled or full): kept for this page.
const memory = new Map<string, string>()
const listeners = new Set<() => void>()

export type PaymentRef = Pick<UnresolvedPayment, 'account' | 'id' | 'walletId'>

/** One record per invoice and wallet that was asked to pay it. */
export const recordKey = (payment: PaymentRef) =>
  `${payment.account}:${payment.id}:${payment.walletId ?? ''}`

export const destinationDigest = (destination: string) =>
  bytesToHex(sha256(utf8ToBytes(destination.trim().toLowerCase())))

/**
 * Whether the invoice can no longer be paid. Counted from the later of its
 * expiry and the attempt: this device's clock may run ahead of the issuer's.
 */
export const isOver = ({ expiresAt, sentAt }: UnresolvedPayment) =>
  expiresAt !== null &&
  Math.max(expiresAt, sentAt) + EXPIRY_MARGIN_MS < Date.now()

function parse(value: string | null | undefined): UnresolvedPayment[] {
  try {
    const payment = JSON.parse(value ?? 'null') as UnresolvedPayment | null
    return Array.isArray(payment?.attempts) &&
      Array.isArray(payment.rejected) &&
      Array.isArray(payment.failures)
      ? [payment]
      : []
  } catch {
    return []
  }
}

/** Everything on record under `prefix`, by storage key. */
function stored(prefix: string): Map<string, string> {
  const found = new Map<string, string>()
  try {
    for (let i = 0; i < window.localStorage.length; i++) {
      const key = window.localStorage.key(i)!
      if (key.startsWith(prefix)) {
        found.set(key, window.localStorage.getItem(key) ?? '')
      }
    }
  } catch {
    // Storage can be disabled in private browsing.
  }
  // Newer than what storage kept, which refused it.
  for (const [key, value] of memory) {
    if (key.startsWith(prefix)) found.set(key, value)
  }
  return found
}

function remove(key: string): void {
  memory.delete(key)
  try {
    window.localStorage.removeItem(key)
  } catch {
    // Storage can be disabled in private browsing.
  }
}

/** Drops what warns of nothing and is about an invoice nobody pays anymore. */
function prune(): void {
  for (const [key, value] of stored(PREFIX)) {
    const [payment] = parse(value)
    if (
      payment &&
      (payment.passed || payment.attempts.length === 0) &&
      Math.max(payment.expiresAt ?? 0, payment.sentAt) + KEEP_MS < Date.now()
    ) {
      remove(key)
    }
  }
  for (const [key, until] of stored(PAID_PREFIX)) {
    if (!(Number(until) > Date.now())) remove(key)
  }
}

function write(key: string, value: string): void {
  memory.delete(key)
  try {
    window.localStorage.setItem(key, value)
  } catch {
    memory.set(key, value)
  }
}

/** Written before the wallet is asked to pay, one key each: tabs share them. */
export function saveUnresolvedPayment(payment: UnresolvedPayment): void {
  prune()
  write(PREFIX + recordKey(payment), JSON.stringify(payment))
  listeners.forEach(notify => notify())
}

/** What is on record for an invoice now, with or without open attempts. */
export function readPayment(ref: PaymentRef): UnresolvedPayment | null {
  const key = PREFIX + recordKey(ref)
  return parse(stored(key).get(key))[0] ?? null
}

/** Ends the open attempts of a payment that was not made. */
export function closePayment(
  payment: UnresolvedPayment,
  failure?: number | null
): void {
  const failures =
    failure === undefined ? payment.failures : [...payment.failures, failure]
  if (failures.length > 0) {
    saveUnresolvedPayment({ ...payment, attempts: [], rejected: [], failures })
  } else {
    remove(PREFIX + recordKey(payment))
    listeners.forEach(notify => notify())
  }
}

/**
 * Takes the user's word that `payment` was not made: only the attempts they
 * were shown, not one that another tab has sent since. Nobody knows the date of
 * such a failure, so the wallet's word on a later attempt at the same invoice
 * is no longer proof.
 */
export function dismissPayment(payment: UnresolvedPayment): void {
  const current = readPayment(payment)
  if (!current) return
  saveUnresolvedPayment({
    ...current,
    attempts: current.attempts.filter(a => !payment.attempts.includes(a)),
    failures: [...current.failures, null]
  })
}

/** Whether an invoice was paid from this browser, whichever wallet or account. */
export const wasInvoicePaid = (id: string): boolean =>
  stored(PAID_PREFIX + id).size > 0

/**
 * Closes a payment that was made, and remembers that its invoice is paid. What
 * was sent to the same destination before it stops warning, since the user went
 * on after the warning; it is not taken for unpaid.
 */
export function paymentMade(payment: UnresolvedPayment): void {
  prune()
  // An invoice that could not be read is its own id, and says too much.
  if (payment.id.length === 64) {
    write(
      PAID_PREFIX + payment.id,
      String(Math.max(payment.expiresAt ?? 0, Date.now()) + KEEP_MS)
    )
  }
  remove(PREFIX + recordKey(payment))
  for (const earlier of unresolvedPayments(payment.account)) {
    if (earlier.id === payment.id) {
      remove(PREFIX + recordKey(earlier))
    } else if (earlier.to === payment.to && earlier.sentAt <= payment.sentAt) {
      saveUnresolvedPayment({ ...earlier, passed: true })
    }
  }
  listeners.forEach(notify => notify())
}

/** The stored records of an account, as one string that changes with them. */
export const unresolvedSnapshot = (account: string): string =>
  [...stored(`${PREFIX}${account}:`)]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([, value]) => value)
    .join('\n')

export const parseUnresolved = (snapshot: string): UnresolvedPayment[] =>
  snapshot
    .split('\n')
    .flatMap(parse)
    .filter(payment => payment.attempts.length > 0)
    .sort((a, b) => a.sentAt - b.sentAt)

/** An account's payments without an outcome, oldest first. */
export const unresolvedPayments = (account: string) =>
  parseUnresolved(unresolvedSnapshot(account))

export function subscribeUnresolved(listener: () => void): () => void {
  listeners.add(listener)
  // Another tab wrote.
  window.addEventListener('storage', listener)
  return () => {
    listeners.delete(listener)
    window.removeEventListener('storage', listener)
  }
}
