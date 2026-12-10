export interface LnurlRequest {
  tag: 'withdrawRequest' | 'payRequest'
  callback: string
  metadata?: string
  defaultDescription?: string
}

export interface LUD03Request extends LnurlRequest {
  tag: 'withdrawRequest'
  k1: string
  minWithdrawable: number
  maxWithdrawable: number
  defaultDescription: string
  /**
   * LUD-19 pay link: a raw LUD-17 `lnurlp://` URL (not bech32) for receiving
   * into the same service. BoltCard SPEC lists this as an optional extension
   * on the withdraw response. Omitted when the card cannot receive.
   *
   * https://github.com/lnurl/luds/blob/luds/19.md
   * https://github.com/boltcard/boltcard/blob/main/docs/SPEC.md
   */
  payLink?: string
}

export interface LUD03CallbackSuccess {
  status: 'OK'
  /**
   * Non-LNURL extension: the paying wallet's balance in msats, when the card
   * owner shares it. Read alongside the payment, so it may or may not already
   * reflect this invoice.
   */
  balance?: number
}

export interface LUD03CallbackError {
  status: 'ERROR'
  reason: string
  /** Same extension as {@link LUD03CallbackSuccess.balance}. */
  balance?: number
}

export interface LUD06Response {
  /**
   * Non-LNURL extension: this address takes coupon transfers on its callback.
   * Absent or false means don't send one. See docs/services/VOUCHERS.md.
   */
  allowVouchers?: boolean
  tag: 'payRequest'
  callback: string
  maxSendable: number
  minSendable: number
  metadata?: string
  payerData?: {
    name?: { mandatory: boolean }
    email?: { mandatory: boolean }
  }
  commentAllowed?: number
  allowsNostr?: boolean
  nostrPubkey?: string
  /** UMA settlement: on-chain assets the address also takes (USDT on Polygon). */
  settlementOptions?: {
    settlementLayer: string
    assets: { identifier: string }[]
  }[]
}

export interface LUD06CallbackError {
  status: 'ERROR'
  reason: string
}

export interface LUD06CallbackSuccess {
  pr: string
  routes: []
  verify?: string
}

/**
 * LUD-21 verify response.
 * See: https://github.com/lnurl/luds/blob/luds/21.md
 */
export interface LUD21VerifySuccess {
  status: 'OK'
  settled: boolean
  preimage: string | null
  pr: string
}

export interface LUD21VerifyError {
  status: 'ERROR'
  reason: string
}
