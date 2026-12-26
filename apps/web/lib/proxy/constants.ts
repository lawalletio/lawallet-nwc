export const PROXY_CONFIG_ID = 'default'
export const PROXY_WALLET_ID = '__lawallet_proxy__'
export const DEFAULT_PROXY_FEE_BPS = 50
export const MAX_PROXY_FEE_BPS = 1000
export const PROXY_RETRY_INTERVAL_MS = 10 * 60 * 1000
export const PROXY_LEASE_MS = 5 * 60 * 1000
export const PROXY_BATCH_SIZE = 10
/** How long after its expiry an invoice the wallet does not know stays open. */
export const PROXY_UNKNOWN_INVOICE_GRACE_MS = 24 * 60 * 60 * 1000
/**
 * `nextRetryAt` is written with this process's clock and read with the
 * database's. Work due "now" has to be claimable at once when that one is
 * behind, or it waits for the next scheduled pass.
 */
export const CLOCK_SKEW_MS = 5_000
