'use client'

import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js'

const PREFIX = 'lawallet-unresolved-payment:'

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
 * A payment that was handed to a wallet and has no outcome yet. It holds no
 * secret, and the destination only as a digest: it outlives the session.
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
  sentAt: number
  /** The wallet answered that it failed, which is not yet proof. */
  rejected?: boolean
  /** Sent more than once: one failure does not speak for all. */
  repeated?: boolean
}

// What storage could not take (disabled or full): kept for this page.
const memory = new Map<string, string>()
const listeners = new Set<() => void>()

type PaymentRef = Pick<UnresolvedPayment, 'account' | 'id' | 'walletId'>

/** One record per invoice and wallet that was asked to pay it. */
export const recordKey = (payment: PaymentRef) =>
  `${payment.account}:${payment.id}:${payment.walletId ?? ''}`

export const destinationDigest = (destination: string) =>
  bytesToHex(sha256(utf8ToBytes(destination.trim().toLowerCase())))

/** Written before the wallet is asked to pay, one key each: tabs share them. */
export function saveUnresolvedPayment(payment: UnresolvedPayment): void {
  const key = PREFIX + recordKey(payment)
  const value = JSON.stringify(payment)
  memory.delete(key)
  try {
    window.localStorage.setItem(key, value)
  } catch {
    memory.set(key, value)
  }
  listeners.forEach(notify => notify())
}

/** Only for a payment whose outcome is known. */
export function resolvePayment(payment: PaymentRef): void {
  const key = PREFIX + recordKey(payment)
  memory.delete(key)
  try {
    window.localStorage.removeItem(key)
  } catch {
    // Storage can be disabled in private browsing.
  }
  listeners.forEach(notify => notify())
}

/** The stored records of an account, as one string that changes with them. */
export function unresolvedSnapshot(account: string): string {
  const prefix = `${PREFIX}${account}:`
  const found = new Map(memory)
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
  return [...found]
    .filter(([key]) => key.startsWith(prefix))
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([, value]) => value)
    .join('\n')
}

export function parseUnresolved(snapshot: string): UnresolvedPayment[] {
  return snapshot
    .split('\n')
    .flatMap(line => {
      try {
        return line ? [JSON.parse(line) as UnresolvedPayment] : []
      } catch {
        return []
      }
    })
    .sort((a, b) => a.sentAt - b.sentAt)
}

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
