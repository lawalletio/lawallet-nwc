'use client'

import {
  invalidateApiPath,
  useApi,
  useMutation,
  withQuery
} from '@/lib/client/hooks/use-api'

export type VoucherStatus =
  | 'MINTED'
  | 'TRANSFER_PENDING'
  | 'TRANSFERRED'
  | 'CLAIMED'
  | 'EXPIRED'
  | 'VOIDED'

/**
 * A `Benefit` from the coupons protocol. Modelled as a discriminated union so
 * the renderer is exhaustive, but every consumer must still handle an unknown
 * `type` — the upstream union grows and an instance running older code should
 * degrade to "we can't summarize this", never crash.
 */
export type VoucherBenefit =
  | { type: 'percent'; percent: number; productDs?: string[]; cap?: BenefitCap }
  | {
      type: 'fixed'
      amount: number
      currency: string
      productDs?: string[]
      cap?: BenefitCap
    }
  | {
      type: 'multibuy'
      buyQty: number
      payQty: number
      productDs?: string[]
      cap?: BenefitCap
    }
  | {
      type: 'buyXgetY'
      buyProductD: string
      giftProductD: string
      cap?: BenefitCap
    }
  | {
      type: 'freeItems'
      items: { d: string; qty: number }[]
      cap?: BenefitCap
    }

export interface BenefitCap {
  amount: number
  currency: string
}

/** Wire shape of `GET /api/wallet/vouchers` — mirrors `VoucherDto`. */
export interface Voucher {
  id: string
  nonce: string
  couponId: string | null
  name: string
  description: string | null
  imageUrl: string | null
  /** Merchant's offer page, when the issuer supplied one. */
  url: string | null
  merchantPubkey: string
  servicePubkey: string
  claimUrl: string
  mintUrl: string | null
  /** Present when the issuing service supports transfers. Gates the Send action. */
  refreshUrl: string | null
  /** The protocol payload. `metadata.coupon` holds the benefit. */
  metadata: { coupon?: VoucherBenefit; [key: string]: unknown } | null
  /** The stored kind-20402 event, when the depositor sent one. */
  voucherEvent: Record<string, unknown> | null
  status: VoucherStatus
  expiresAt: string | null
  claimedAt: string | null
  statusCheckedAt: string | null
  depositedBy: string
  /** Where it was sent, once TRANSFERRED. */
  transferredTo: string | null
  createdAt: string
}

export interface VoucherSettings {
  policy: 'ANYONE' | 'ALLOWLIST'
  /** Whether this address advertises that it takes LNURL voucher transfers. */
  allowVouchers: boolean
  allowlist: { pubkey: string; npub: string }[]
}

interface RefreshResult {
  voucher: Voucher
  /** False when the poll was skipped (terminal status or still cooling down). */
  checked: boolean
}

const LIST_PATH = '/api/wallet/vouchers'
const SETTINGS_PATH = '/api/wallet/vouchers/settings'

export function useVouchers(status?: VoucherStatus) {
  return useApi<Voucher[]>(withQuery(LIST_PATH, { status }))
}

export function useVoucher(id: string | null) {
  return useApi<Voucher>(id ? `${LIST_PATH}/${encodeURIComponent(id)}` : null)
}

export function useVoucherSettings() {
  return useApi<VoucherSettings>(SETTINGS_PATH)
}

export function useVoucherMutations() {
  const refresh = useMutation<void, RefreshResult>()
  const send = useMutation<
    { address: string; comment?: string },
    { voucher: Voucher }
  >()
  const remove = useMutation<void, { deleted: boolean }>()
  const saveSettings = useMutation<
    {
      policy: VoucherSettings['policy']
      allowVouchers: boolean
      allowlist: string[]
    },
    VoucherSettings
  >()

  return {
    /** Re-read one voucher's status from its coupon-manager service. */
    refreshVoucher: async (id: string) => {
      const result = await refresh.mutate(
        'post',
        `${LIST_PATH}/${encodeURIComponent(id)}/refresh`
      )
      invalidateApiPath(LIST_PATH)
      return result
    },

    /** Hand the coupon to a lightning address. Irreversible once accepted. */
    sendVoucher: async (
      id: string,
      input: { address: string; comment?: string }
    ) => {
      const path = `${LIST_PATH}/${encodeURIComponent(id)}`
      try {
        return await send.mutate('post', `${path}/send`, input)
      } finally {
        // On failure too: the voucher may be on hold, or already gone.
        invalidateApiPath(LIST_PATH)
        invalidateApiPath(path)
      }
    },

    deleteVoucher: async (id: string) => {
      await remove.mutate('del', `${LIST_PATH}/${encodeURIComponent(id)}`)
      invalidateApiPath(LIST_PATH)
    },

    saveVoucherSettings: async (input: {
      policy: VoucherSettings['policy']
      allowVouchers: boolean
      allowlist: string[]
    }) => {
      const saved = await saveSettings.mutate('put', SETTINGS_PATH, input)
      invalidateApiPath(SETTINGS_PATH)
      return saved
    },

    refreshing: refresh.loading,
    sending: send.loading,
    deleting: remove.loading,
    savingSettings: saveSettings.loading
  }
}
