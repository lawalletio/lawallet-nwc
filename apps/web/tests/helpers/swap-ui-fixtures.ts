import type { BankAccount, Swap } from '@/components/admin/swaps/swap-shared'

/** Fixtures for the swap UI tests: the DTOs the browser receives. */
export const ALIAS = 'mi.alias.mp'
export const CBU = '0000003100010000000001'
export const BOLT11 = 'lnbc125u1swaporder'

/** What `GET /api/wallet/alias/[query]` answers for `ALIAS`. */
export const ACCOUNT: BankAccount = {
  cvu: CBU,
  alias: ALIAS,
  bank: 'Mercado Pago',
  icon: null,
  owners: [{ type: 'F', cuit: '20123456789', name: 'Juan Perez' }]
}

/** A pending, unpaid Lightning order of 10.000 ARS through Wapu. */
export function swapDto(overrides: Partial<Swap> = {}): Swap {
  return {
    id: 'swap-1',
    provider: 'wapu',
    externalId: 'dep-1',
    destination: ALIAS,
    holderName: 'Juan Perez',
    amountArs: 10_000,
    amountSats: 12_500,
    amountUsdt: null,
    network: 'lightning',
    bolt11: BOLT11,
    paymentHash: null,
    payinAddress: null,
    bip21: null,
    payinTx: null,
    status: 'PENDING',
    providerStatus: null,
    receiptUrl: null,
    expiresAt: null,
    paidAt: null,
    createdAt: '2026-08-10T11:00:00.000Z',
    updatedAt: '2026-08-10T11:05:00.000Z',
    ...overrides
  }
}
