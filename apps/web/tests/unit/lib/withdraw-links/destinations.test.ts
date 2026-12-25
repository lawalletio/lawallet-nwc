import { beforeEach, describe, expect, it, vi } from 'vitest'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}))
vi.mock('@/lib/proxy/lnurl', () => ({
  fetchDestinationMetadata: vi.fn(),
  requestDestinationInvoice: vi.fn()
}))
vi.mock('@/lib/wallet/card-activation-onboarding', () => ({
  resolveClaimWallet: vi.fn()
}))
vi.mock('@/lib/wallet/drivers', () => ({ driverForWallet: vi.fn() }))
vi.mock('@/lib/wallet/nwc-send-capability', () => ({
  nwcWalletCanSend: vi.fn()
}))

import {
  invoiceFromAddress,
  invoiceFromOwnWallet
} from '@/lib/withdraw-links/destinations'
import { loadSourceWallet } from '@/lib/withdraw-links/source-wallet'
import { ClaimRejection } from '@/lib/withdraw-links/invoice'
import {
  fetchDestinationMetadata,
  requestDestinationInvoice
} from '@/lib/proxy/lnurl'
import { resolveClaimWallet } from '@/lib/wallet/card-activation-onboarding'
import { driverForWallet } from '@/lib/wallet/drivers'
import { nwcWalletCanSend } from '@/lib/wallet/nwc-send-capability'
import { createWithdrawLinkFixture } from '@/tests/helpers/fixtures'

const link = createWithdrawLinkFixture({
  amountSats: 21,
  walletId: 'source-wallet',
  description: 'gift'
}) as never

async function reason(promise: Promise<unknown>): Promise<string> {
  const err = await promise.then(
    () => null,
    e => e
  )
  if (!(err instanceof ClaimRejection)) throw err ?? new Error('no rejection')
  return err.reason
}

beforeEach(() => {
  resetPrismaMock()
  vi.clearAllMocks()
})

describe('invoiceFromAddress', () => {
  const metadata = { minSendable: 1_000, maxSendable: 1_000_000 }

  it('asks the address for exactly the link amount, normalising the input', async () => {
    vi.mocked(fetchDestinationMetadata).mockResolvedValue(metadata as never)
    vi.mocked(requestDestinationInvoice).mockResolvedValue({
      bolt11: 'lnbc1invoice'
    } as never)

    await expect(
      invoiceFromAddress(link, ' lightning:Alice@Example.com ')
    ).resolves.toBe('lnbc1invoice')
    expect(fetchDestinationMetadata).toHaveBeenCalledWith('alice@example.com')
    expect(requestDestinationInvoice).toHaveBeenCalledWith({
      metadata,
      amountMsats: 21_000,
      comment: 'Withdraw link: gift'
    })
  })

  it('refuses something that is not an address without any request', async () => {
    expect(await reason(invoiceFromAddress(link, 'not-an-address'))).toBe(
      'DESTINATION_FAILED'
    )
    expect(fetchDestinationMetadata).not.toHaveBeenCalled()
  })

  it('refuses an address whose range excludes the amount', async () => {
    vi.mocked(fetchDestinationMetadata).mockResolvedValue({
      minSendable: 50_000,
      maxSendable: 100_000
    } as never)
    expect(await reason(invoiceFromAddress(link, 'alice@example.com'))).toBe(
      'DESTINATION_FAILED'
    )
    expect(requestDestinationInvoice).not.toHaveBeenCalled()
  })

  it('turns a network or protocol error into a clean rejection', async () => {
    vi.mocked(fetchDestinationMetadata).mockRejectedValue(
      new Error('AbortError: The operation was aborted')
    )
    expect(await reason(invoiceFromAddress(link, 'alice@example.com'))).toBe(
      'DESTINATION_FAILED'
    )
  })
})

describe('invoiceFromOwnWallet', () => {
  it('creates the invoice on the chosen wallet', async () => {
    vi.mocked(resolveClaimWallet).mockResolvedValue('dest-wallet')
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue({
      id: 'dest-wallet'
    } as never)
    const makeInvoice = vi.fn().mockResolvedValue({ bolt11: 'lnbc1own' })
    vi.mocked(driverForWallet).mockReturnValue({
      driver: { makeInvoice },
      config: { c: 1 }
    } as never)

    await expect(
      invoiceFromOwnWallet(link, 'user-1', 'dest-wallet')
    ).resolves.toBe('lnbc1own')
    expect(resolveClaimWallet).toHaveBeenCalledWith({
      userId: 'user-1',
      explicitWalletId: 'dest-wallet'
    })
    expect(makeInvoice).toHaveBeenCalledWith(
      { c: 1 },
      { amountSats: 21, description: 'Withdraw link: gift' }
    )
  })

  it.each([
    [
      'a wallet that is not theirs',
      () =>
        vi.mocked(resolveClaimWallet).mockRejectedValue(new Error('not yours')),
      'DESTINATION_FAILED'
    ],
    [
      'no wallet could be set up',
      () => vi.mocked(resolveClaimWallet).mockResolvedValue(null as never),
      'DESTINATION_FAILED'
    ],
    [
      'the wallet paying the link',
      () => vi.mocked(resolveClaimWallet).mockResolvedValue('source-wallet'),
      'SAME_WALLET'
    ],
    [
      'a wallet row that vanished',
      () => {
        vi.mocked(resolveClaimWallet).mockResolvedValue('dest-wallet')
        vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(null)
      },
      'DESTINATION_FAILED'
    ],
    [
      'a wallet that cannot make an invoice',
      () => {
        vi.mocked(resolveClaimWallet).mockResolvedValue('dest-wallet')
        vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue({
          id: 'dest-wallet'
        } as never)
        vi.mocked(driverForWallet).mockReturnValue({
          driver: { makeInvoice: vi.fn().mockRejectedValue(new Error('x')) },
          config: {}
        } as never)
      },
      'DESTINATION_FAILED'
    ]
  ])('refuses %s', async (_label, arrange, expected) => {
    arrange()
    expect(await reason(invoiceFromOwnWallet(link, 'user-1', undefined))).toBe(
      expected
    )
  })
})

describe('loadSourceWallet', () => {
  const nwc = {
    id: 'source-wallet',
    type: 'NWC',
    status: 'ACTIVE',
    config: {}
  }
  const canFund = { payInvoice: vi.fn(), lookupPayment: vi.fn() }

  it('returns a wallet that can pay and look payments up', async () => {
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(
      nwc as never
    )
    vi.mocked(driverForWallet).mockReturnValue({
      driver: canFund,
      config: {}
    } as never)
    vi.mocked(nwcWalletCanSend).mockResolvedValue(true)
    await expect(
      loadSourceWallet('source-wallet', { requireSend: true })
    ).resolves.toMatchObject({ wallet: nwc, driver: canFund })
  })

  it.each([
    [
      'a missing wallet',
      () =>
        vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(null)
    ],
    [
      'an inactive wallet',
      () =>
        vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue({
          ...nwc,
          status: 'DISABLED'
        } as never)
    ],
    [
      'a driver without lookups',
      () => {
        vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(
          nwc as never
        )
        vi.mocked(driverForWallet).mockReturnValue({
          driver: { payInvoice: vi.fn() },
          config: {}
        } as never)
      }
    ],
    [
      'an NWC connection without pay permission',
      () => {
        vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(
          nwc as never
        )
        vi.mocked(driverForWallet).mockReturnValue({
          driver: canFund,
          config: {}
        } as never)
        vi.mocked(nwcWalletCanSend).mockResolvedValue(false)
      }
    ],
    [
      'a config the driver rejects',
      () => {
        vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(
          nwc as never
        )
        vi.mocked(driverForWallet).mockImplementation(() => {
          throw new Error('bad config')
        })
      }
    ]
  ])('is null for %s', async (_label, arrange) => {
    arrange()
    await expect(
      loadSourceWallet('source-wallet', { requireSend: true })
    ).resolves.toBeNull()
  })

  it.each(['DISABLED', 'REVOKED', 'DEAD'])(
    'still resolves a %s wallet for a lookup, but never to pay from',
    async status => {
      vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue({
        ...nwc,
        status
      } as never)
      vi.mocked(driverForWallet).mockReturnValue({
        driver: canFund,
        config: {}
      } as never)
      vi.mocked(nwcWalletCanSend).mockResolvedValue(true)

      // A claim made while the wallet was active must still be resolvable.
      await expect(
        loadSourceWallet('source-wallet', { requireSend: false })
      ).resolves.toMatchObject({ driver: canFund })
      await expect(
        loadSourceWallet('source-wallet', { requireSend: true })
      ).resolves.toBeNull()
    }
  )

  it('pays a new claim only for the owner of the wallet, and looks payments up for anyone', async () => {
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue({
      ...nwc,
      userId: 'new-owner'
    } as never)
    vi.mocked(driverForWallet).mockReturnValue({
      driver: canFund,
      config: {}
    } as never)
    vi.mocked(nwcWalletCanSend).mockResolvedValue(true)
    const load = (ownerId?: string) =>
      loadSourceWallet('source-wallet', { requireSend: true, ownerId })

    await expect(load('old-owner')).resolves.toBeNull()
    await expect(load('new-owner')).resolves.not.toBeNull()
    await expect(
      loadSourceWallet('source-wallet', { requireSend: false })
    ).resolves.not.toBeNull()
  })

  it('skips the send probe when only a lookup is needed', async () => {
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(
      nwc as never
    )
    vi.mocked(driverForWallet).mockReturnValue({
      driver: canFund,
      config: {}
    } as never)
    await expect(
      loadSourceWallet('source-wallet', { requireSend: false })
    ).resolves.not.toBeNull()
    expect(nwcWalletCanSend).not.toHaveBeenCalled()
  })
})
