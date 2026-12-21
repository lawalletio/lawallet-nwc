/**
 * Amount bounds for LUD-16 pay requests, in millisatoshis. The metadata route
 * advertises them and the callback enforces them, so both read from here.
 */

/** Wallet-backed address: 1 sat … 1,000,000 sats. */
export const LUD16_MIN_SENDABLE_MSATS = 1000
export const LUD16_MAX_SENDABLE_MSATS = 1_000_000_000

/**
 * Ceiling for any invoice we record: `Invoice.amountSats` is an int4. A
 * proxied address advertises the destination's own range, which can exceed it.
 */
export const MAX_INVOICE_AMOUNT_MSATS = 2_147_483_647 * 1000
