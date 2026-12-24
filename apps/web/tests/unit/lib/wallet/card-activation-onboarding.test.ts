import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/lib/config', () => ({
  getConfig: vi.fn(() => ({
    maintenance: { enabled: false }
  }))
}))

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}))

vi.mock('@/lib/settings', () => ({
  getSettings: vi.fn(async () => ({}))
}))

vi.mock('@/lib/wallet/lncurl-wallet', () => ({
  createLncurlRemoteWallet: vi.fn()
}))

vi.mock('@/lib/wallet/drivers', () => ({
  driverForWallet: vi.fn()
}))

import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'
import { getSettings } from '@/lib/settings'
import { createLncurlRemoteWallet } from '@/lib/wallet/lncurl-wallet'
import { driverForWallet } from '@/lib/wallet/drivers'
import {
  PaymentOutcomeUnknownError,
  PaymentRejectedError
} from '@/lib/wallet/drivers/errors'
import { logger } from '@/lib/logger'
import {
  deliverReservedSatsBonus,
  evaluateActivationBonuses,
  hasReservedFreeAddress,
  owesFreeFirstAddress,
  redeemFreeAddressReservation,
  reserveActivationBonuses,
  resolveClaimWallet
} from '@/lib/wallet/card-activation-onboarding'

beforeEach(() => {
  resetPrismaMock()
  vi.clearAllMocks()
  vi.mocked(getSettings).mockResolvedValue({})
})

describe('resolveClaimWallet', () => {
  it('binds an explicit ACTIVE wallet owned by the claimer', async () => {
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue({
      id: 'w1',
      userId: 'user1',
      status: 'ACTIVE'
    } as any)

    await expect(
      resolveClaimWallet({ userId: 'user1', explicitWalletId: 'w1' })
    ).resolves.toBe('w1')
  })

  it("rejects an explicit wallet that is not the claimer's ACTIVE wallet", async () => {
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue({
      id: 'w2',
      userId: 'other',
      status: 'ACTIVE'
    } as any)

    await expect(
      resolveClaimWallet({ userId: 'user1', explicitWalletId: 'w2' })
    ).rejects.toThrow('Unknown or inactive wallet')
  })

  it('prefers the primary-address wallet over minting a new one', async () => {
    vi.mocked(prismaMock.lightningAddress.findFirst).mockResolvedValue({
      mode: 'CUSTOM_NWC',
      remoteWalletId: 'primary-1',
      remoteWallet: { id: 'primary-1', status: 'ACTIVE' }
    } as any)

    await expect(resolveClaimWallet({ userId: 'user1' })).resolves.toBe(
      'primary-1'
    )
    expect(createLncurlRemoteWallet).not.toHaveBeenCalled()
  })

  it('falls back to any ACTIVE wallet, then LNCurl', async () => {
    vi.mocked(prismaMock.lightningAddress.findFirst).mockResolvedValue(null)
    vi.mocked(prismaMock.remoteWallet.findFirst).mockResolvedValue({
      id: 'active-1'
    } as any)

    await expect(resolveClaimWallet({ userId: 'user1' })).resolves.toBe(
      'active-1'
    )
    expect(createLncurlRemoteWallet).not.toHaveBeenCalled()
  })

  it('mints an LNCurl wallet when the claimer has none', async () => {
    vi.mocked(prismaMock.lightningAddress.findFirst).mockResolvedValue(null)
    vi.mocked(prismaMock.remoteWallet.findFirst).mockResolvedValue(null)
    vi.mocked(createLncurlRemoteWallet).mockResolvedValue({
      id: 'lncurl-1'
    } as any)

    await expect(resolveClaimWallet({ userId: 'user1' })).resolves.toBe(
      'lncurl-1'
    )
  })

  it('returns null when LNCurl minting fails', async () => {
    vi.mocked(prismaMock.lightningAddress.findFirst).mockResolvedValue(null)
    vi.mocked(prismaMock.remoteWallet.findFirst).mockResolvedValue(null)
    vi.mocked(createLncurlRemoteWallet).mockRejectedValue(new Error('down'))

    await expect(resolveClaimWallet({ userId: 'user1' })).resolves.toBeNull()
  })
})

describe('evaluateActivationBonuses', () => {
  it('reserves a free address on a first claim for a user with no address', async () => {
    vi.mocked(prismaMock.lightningAddress.findFirst).mockResolvedValue(null)
    vi.mocked(prismaMock.cardActivationToken.findFirst).mockResolvedValue(null)
    vi.mocked(prismaMock.cardActivationBonus.findFirst).mockResolvedValue(null)

    const result = await evaluateActivationBonuses({
      userId: 'user1',
      cardId: 'card1'
    })

    expect(result).toEqual({
      freeLightningAddress: true,
      needsLightningAddress: true,
      sats: { eligible: false }
    })
  })

  it('does not grant a free address when the setting is off', async () => {
    vi.mocked(getSettings).mockResolvedValue({
      card_free_ln_enabled: 'false'
    })
    vi.mocked(prismaMock.lightningAddress.findFirst).mockResolvedValue(null)
    vi.mocked(prismaMock.cardActivationToken.findFirst).mockResolvedValue(null)
    vi.mocked(prismaMock.cardActivationBonus.findFirst).mockResolvedValue(null)

    const result = await evaluateActivationBonuses({
      userId: 'user1',
      cardId: 'card1'
    })

    expect(result.freeLightningAddress).toBe(false)
    expect(result.needsLightningAddress).toBe(true)
  })

  it('still grants a free address when the card was claimed before', async () => {
    vi.mocked(prismaMock.lightningAddress.findFirst).mockResolvedValue(null)
    vi.mocked(prismaMock.cardActivationToken.findFirst).mockResolvedValue({
      id: 'old'
    } as any)
    vi.mocked(prismaMock.cardActivationBonus.findFirst).mockResolvedValue(null)

    const result = await evaluateActivationBonuses({
      userId: 'user1',
      cardId: 'card1'
    })

    expect(result.freeLightningAddress).toBe(true)
    expect(result.needsLightningAddress).toBe(true)
  })

  it('does not grant a free address when the user already used the bonus', async () => {
    vi.mocked(prismaMock.lightningAddress.findFirst).mockResolvedValue(null)
    vi.mocked(prismaMock.cardActivationToken.findFirst).mockResolvedValue(null)
    vi.mocked(prismaMock.cardActivationBonus.findFirst).mockResolvedValue({
      id: 'used'
    } as any)

    const result = await evaluateActivationBonuses({
      userId: 'user1',
      cardId: 'card1'
    })

    expect(result.freeLightningAddress).toBe(false)
  })

  it('does not steal eligibility from a user who already has an address', async () => {
    vi.mocked(prismaMock.lightningAddress.findFirst).mockResolvedValue({
      username: 'alice'
    } as any)

    const result = await evaluateActivationBonuses({
      userId: 'user1',
      cardId: 'card1'
    })

    expect(result.freeLightningAddress).toBe(false)
    expect(result.needsLightningAddress).toBe(false)
  })

  it('marks sats eligible when configured and the card has no redeemed grant', async () => {
    vi.mocked(getSettings).mockResolvedValue({
      card_sats_bonus_enabled: 'true',
      card_sats_bonus_amount: '500',
      card_sats_bonus_wallet_id: 'treasury-1'
    })
    vi.mocked(prismaMock.lightningAddress.findFirst).mockResolvedValue({
      username: 'alice'
    } as any)
    vi.mocked(prismaMock.cardActivationBonus.findUnique).mockResolvedValue(null)
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue({
      id: 'treasury-1',
      status: 'ACTIVE'
    } as any)

    const result = await evaluateActivationBonuses({
      userId: 'user1',
      cardId: 'card1'
    })

    expect(result.sats).toEqual({
      eligible: true,
      amountSats: 500,
      sourceWalletId: 'treasury-1'
    })
    expect(result.freeLightningAddress).toBe(false)
  })

  it('does not mark sats eligible when the card already redeemed them', async () => {
    vi.mocked(getSettings).mockResolvedValue({
      card_sats_bonus_enabled: 'true',
      card_sats_bonus_amount: '500',
      card_sats_bonus_wallet_id: 'treasury-1'
    })
    vi.mocked(prismaMock.lightningAddress.findFirst).mockResolvedValue(null)
    vi.mocked(prismaMock.cardActivationBonus.findUnique).mockResolvedValue({
      id: 'sats-1',
      status: 'REDEEMED'
    } as any)

    const result = await evaluateActivationBonuses({
      userId: 'user1',
      cardId: 'card1'
    })

    expect(result.sats.eligible).toBe(false)
  })

  it('keeps sats eligible when a reserved grant is still outstanding', async () => {
    vi.mocked(getSettings).mockResolvedValue({
      card_sats_bonus_enabled: 'true',
      card_sats_bonus_amount: '500',
      card_sats_bonus_wallet_id: 'treasury-1'
    })
    vi.mocked(prismaMock.lightningAddress.findFirst).mockResolvedValue(null)
    vi.mocked(prismaMock.cardActivationToken.findFirst).mockResolvedValue(null)
    vi.mocked(prismaMock.cardActivationBonus.findFirst).mockResolvedValue(null)
    vi.mocked(prismaMock.cardActivationBonus.findUnique).mockResolvedValue({
      id: 'sats-1',
      status: 'RESERVED'
    } as any)
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue({
      id: 'treasury-1',
      status: 'ACTIVE'
    } as any)

    const result = await evaluateActivationBonuses({
      userId: 'user1',
      cardId: 'card1'
    })

    expect(result.sats.eligible).toBe(true)
  })

  it('does not mark sats eligible when the treasury wallet is inactive', async () => {
    vi.mocked(getSettings).mockResolvedValue({
      card_sats_bonus_enabled: 'true',
      card_sats_bonus_amount: '500',
      card_sats_bonus_wallet_id: 'treasury-1'
    })
    vi.mocked(prismaMock.lightningAddress.findFirst).mockResolvedValue(null)
    vi.mocked(prismaMock.cardActivationBonus.findUnique).mockResolvedValue(null)
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue({
      id: 'treasury-1',
      status: 'DISABLED'
    } as any)

    const result = await evaluateActivationBonuses({
      userId: 'user1',
      cardId: 'card1'
    })

    expect(result.sats.eligible).toBe(false)
  })
})

describe('reserveActivationBonuses', () => {
  it('creates a free-address grant and upserts a sats grant', async () => {
    await reserveActivationBonuses(
      {
        userId: 'user1',
        cardId: 'card1',
        eligibility: {
          freeLightningAddress: true,
          needsLightningAddress: true,
          sats: {
            eligible: true,
            amountSats: 210,
            sourceWalletId: 'treasury-1'
          }
        }
      },
      prismaMock as any
    )

    expect(prismaMock.cardActivationBonus.create).toHaveBeenCalledWith({
      data: {
        cardId: 'card1',
        userId: 'user1',
        kind: 'FREE_ADDRESS',
        status: 'RESERVED'
      }
    })
    expect(prismaMock.cardActivationBonus.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          kind: 'SATS',
          amountSats: 210,
          sourceWalletId: 'treasury-1'
        })
      })
    )
  })

  it('skips the insert when another account already holds the card bonus', async () => {
    vi.mocked(prismaMock.cardActivationBonus.findUnique).mockResolvedValue({
      id: 'grant-1',
      userId: 'previous-holder'
    } as any)

    await reserveActivationBonuses(
      {
        userId: 'user1',
        cardId: 'card1',
        eligibility: {
          freeLightningAddress: true,
          needsLightningAddress: true,
          sats: { eligible: false }
        }
      },
      prismaMock as any
    )

    expect(prismaMock.cardActivationBonus.create).not.toHaveBeenCalled()
  })

  it('leaves an existing reservation for the same account in place', async () => {
    vi.mocked(prismaMock.cardActivationBonus.findUnique).mockResolvedValue({
      id: 'grant-1',
      userId: 'user1'
    } as any)

    await reserveActivationBonuses(
      {
        userId: 'user1',
        cardId: 'card1',
        eligibility: {
          freeLightningAddress: true,
          needsLightningAddress: true,
          sats: { eligible: false }
        }
      },
      prismaMock as any
    )

    expect(prismaMock.cardActivationBonus.create).not.toHaveBeenCalled()
  })

  it('does nothing when no bonus is eligible', async () => {
    await reserveActivationBonuses(
      {
        userId: 'user1',
        cardId: 'card1',
        eligibility: {
          freeLightningAddress: false,
          needsLightningAddress: false,
          sats: { eligible: false }
        }
      },
      prismaMock as any
    )

    expect(prismaMock.cardActivationBonus.create).not.toHaveBeenCalled()
    expect(prismaMock.cardActivationBonus.upsert).not.toHaveBeenCalled()
  })
})

describe('deliverReservedSatsBonus', () => {
  /** A grant row whose claim/release updates are atomic, like the real table. */
  function storedGrant(overrides: Record<string, unknown> = {}) {
    const grant = {
      id: 'sats-1',
      status: 'RESERVED',
      amountSats: 21,
      sourceWalletId: 'treasury-1',
      ...overrides
    }
    vi.mocked(prismaMock.cardActivationBonus.findUnique).mockImplementation(
      (async () => ({ ...grant })) as any
    )
    vi.mocked(prismaMock.cardActivationBonus.updateMany).mockImplementation(
      (async ({ where, data }: any) => {
        if (grant.status !== where.status) return { count: 0 }
        grant.status = data.status
        return { count: 1 }
      }) as any
    )
    return grant
  }

  function activeWallets(inactiveId?: string) {
    ;(prismaMock.remoteWallet.findUnique as any).mockImplementation(
      async ({ where }: any) =>
        ({
          id: where.id,
          status: where.id === inactiveId ? 'DISABLED' : 'ACTIVE',
          type: 'NWC',
          config: {}
        }) as any
    )
  }

  function drivers(payInvoice: ReturnType<typeof vi.fn>) {
    const makeInvoice = vi.fn().mockResolvedValue({ bolt11: 'lnbc21' })
    vi.mocked(driverForWallet).mockReturnValue({
      driver: { makeInvoice, payInvoice },
      config: { connectionString: 'nostr+walletconnect://x' }
    } as any)
    return makeInvoice
  }

  const deliver = () =>
    deliverReservedSatsBonus({ cardId: 'card1', userWalletId: 'user-w1' })

  it('claims the reserved grant before paying it', async () => {
    const grant = storedGrant()
    activeWallets()
    const payInvoice = vi.fn(async () => {
      expect(grant.status).toBe('REDEEMED')
      return { preimage: 'ff' }
    })
    drivers(payInvoice)

    await expect(deliver()).resolves.toEqual({ granted: true, amountSats: 21 })
    expect(payInvoice).toHaveBeenCalledOnce()
    expect(grant.status).toBe('REDEEMED')
  })

  it('pays once when two activations deliver the same grant concurrently', async () => {
    storedGrant()
    activeWallets()
    const payInvoice = vi.fn().mockResolvedValue({ preimage: 'ff' })
    drivers(payInvoice)

    const results = await Promise.all([deliver(), deliver()])

    expect(payInvoice).toHaveBeenCalledOnce()
    expect(results.filter(result => result.granted)).toHaveLength(1)
  })

  it('keeps the grant redeemed when the payment outcome is unknown', async () => {
    const grant = storedGrant()
    activeWallets()
    const payInvoice = vi
      .fn()
      .mockRejectedValue(
        new PaymentOutcomeUnknownError(
          'Direct NWC payment outcome is unknown',
          'DIRECT'
        )
      )
    drivers(payInvoice)

    await expect(deliver()).resolves.toEqual({ granted: false, amountSats: 21 })
    expect(grant.status).toBe('REDEEMED')
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ cardId: 'card1' }),
      expect.stringContaining('outcome unknown')
    )

    // The payment may still settle, so a later activation must not pay again.
    await expect(deliver()).resolves.toEqual({ granted: false })
    expect(payInvoice).toHaveBeenCalledOnce()
  })

  it('keeps the grant redeemed when the wallet reports a failure after dispatch', async () => {
    const grant = storedGrant()
    activeWallets()
    drivers(
      vi.fn().mockRejectedValue(
        new PaymentRejectedError('NWC wallet rejected payment', {
          code: 'PAYMENT_FAILED'
        })
      )
    )

    await deliver()

    expect(grant.status).toBe('REDEEMED')
  })

  it.each(['INSUFFICIENT_BALANCE', 'NOT_SENT'])(
    'releases the grant for a retry when the payment never left (%s)',
    async code => {
      const grant = storedGrant()
      activeWallets()
      const payInvoice = vi
        .fn()
        .mockRejectedValueOnce(
          new PaymentRejectedError('NWC wallet rejected payment', {
            code
          })
        )
        .mockResolvedValueOnce({ preimage: 'ff' })
      drivers(payInvoice)

      await expect(deliver()).resolves.toEqual({
        granted: false,
        amountSats: 21
      })
      expect(grant.status).toBe('RESERVED')

      await expect(deliver()).resolves.toEqual({
        granted: true,
        amountSats: 21
      })
      expect(payInvoice).toHaveBeenCalledTimes(2)
      expect(grant.status).toBe('REDEEMED')
    }
  )

  it('does not pay a redeemed grant again', async () => {
    storedGrant({ status: 'REDEEMED' })

    await expect(deliver()).resolves.toEqual({ granted: false })
    expect(driverForWallet).not.toHaveBeenCalled()
  })

  it('does not pay when there is no grant or destination wallet', async () => {
    vi.mocked(prismaMock.cardActivationBonus.findUnique).mockResolvedValue(null)

    await expect(deliver()).resolves.toEqual({ granted: false })

    const grant = storedGrant()

    await expect(
      deliverReservedSatsBonus({ cardId: 'card1', userWalletId: null })
    ).resolves.toEqual({ granted: false, amountSats: 21 })
    expect(driverForWallet).not.toHaveBeenCalled()
    expect(grant.status).toBe('RESERVED')
  })

  it('does not pay when the grant has no amount or source wallet', async () => {
    const grant = storedGrant({ amountSats: 0 })

    await expect(deliver()).resolves.toEqual({ granted: false, amountSats: 0 })
    expect(driverForWallet).not.toHaveBeenCalled()
    expect(grant.status).toBe('RESERVED')
  })

  it.each(['user-w1', 'treasury-1'])(
    'leaves the grant reserved when wallet %s is inactive',
    async inactiveId => {
      const grant = storedGrant()
      activeWallets(inactiveId)

      await expect(deliver()).resolves.toEqual({
        granted: false,
        amountSats: 21
      })
      expect(driverForWallet).not.toHaveBeenCalled()
      expect(grant.status).toBe('RESERVED')
    }
  )

  it('leaves the grant reserved when the invoice cannot be created', async () => {
    const grant = storedGrant()
    activeWallets()
    const payInvoice = vi.fn()
    drivers(payInvoice).mockRejectedValue(new Error('wallet offline'))

    await expect(deliver()).resolves.toEqual({ granted: false, amountSats: 21 })
    expect(payInvoice).not.toHaveBeenCalled()
    expect(grant.status).toBe('RESERVED')
  })

  it('does not pay when the claim itself fails', async () => {
    const grant = storedGrant()
    activeWallets()
    const payInvoice = vi.fn()
    drivers(payInvoice)
    vi.mocked(prismaMock.cardActivationBonus.updateMany).mockRejectedValueOnce(
      new Error('db unavailable')
    )

    await expect(deliver()).resolves.toEqual({ granted: false, amountSats: 21 })
    expect(payInvoice).not.toHaveBeenCalled()
    // Nothing was claimed, so there is nothing to release either.
    expect(prismaMock.cardActivationBonus.updateMany).toHaveBeenCalledOnce()
    expect(grant.status).toBe('RESERVED')
  })

  it('still resolves when the grant cannot be released', async () => {
    const grant = storedGrant()
    activeWallets()
    drivers(vi.fn()).mockRejectedValue(new Error('wallet offline'))
    vi.mocked(prismaMock.cardActivationBonus.updateMany)
      .mockImplementationOnce((async () => {
        grant.status = 'REDEEMED'
        return { count: 1 }
      }) as any)
      .mockRejectedValueOnce(new Error('db unavailable'))

    await expect(deliver()).resolves.toEqual({ granted: false, amountSats: 21 })
  })
})

describe('owesFreeFirstAddress', () => {
  it('is free for a cardholder who has never had an address', async () => {
    vi.mocked(prismaMock.lightningAddress.findFirst).mockResolvedValue(null)
    vi.mocked(prismaMock.cardActivationBonus.findFirst).mockResolvedValue(null)
    vi.mocked(prismaMock.card.findFirst).mockResolvedValue({
      id: 'card-1'
    } as any)

    await expect(owesFreeFirstAddress('user1')).resolves.toBe(true)
  })

  it('is off when the operator disables the bonus', async () => {
    vi.mocked(getSettings).mockResolvedValue({
      card_free_ln_enabled: 'false'
    })

    await expect(owesFreeFirstAddress('user1')).resolves.toBe(false)
    expect(prismaMock.card.findFirst).not.toHaveBeenCalled()
  })

  it('is not free once the account has an address or has redeemed the bonus', async () => {
    vi.mocked(prismaMock.lightningAddress.findFirst).mockResolvedValue({
      username: 'alice'
    } as any)
    vi.mocked(prismaMock.card.findFirst).mockResolvedValue({
      id: 'card-1'
    } as any)

    await expect(owesFreeFirstAddress('user1')).resolves.toBe(false)

    vi.mocked(prismaMock.lightningAddress.findFirst).mockResolvedValue(null)
    vi.mocked(prismaMock.cardActivationBonus.findFirst).mockResolvedValue({
      id: 'used'
    } as any)

    await expect(owesFreeFirstAddress('user1')).resolves.toBe(false)
  })

  it('is not free for an account that has not activated a card', async () => {
    vi.mocked(prismaMock.lightningAddress.findFirst).mockResolvedValue(null)
    vi.mocked(prismaMock.cardActivationBonus.findFirst).mockResolvedValue(null)
    vi.mocked(prismaMock.card.findFirst).mockResolvedValue(null)

    await expect(owesFreeFirstAddress('user1')).resolves.toBe(false)
  })
})

describe('free address reservation', () => {
  it('reports and redeems a reserved grant', async () => {
    vi.mocked(prismaMock.cardActivationBonus.findFirst).mockResolvedValue({
      id: 'grant-1'
    } as any)

    await expect(hasReservedFreeAddress('user1')).resolves.toBe(true)
    await expect(redeemFreeAddressReservation('user1')).resolves.toBe(true)
    expect(prismaMock.cardActivationBonus.update).toHaveBeenCalledWith({
      where: { id: 'grant-1' },
      data: { status: 'REDEEMED' }
    })
  })

  it('returns false when no reserved grant exists', async () => {
    vi.mocked(prismaMock.cardActivationBonus.findFirst).mockResolvedValue(null)

    await expect(hasReservedFreeAddress('user1')).resolves.toBe(false)
    await expect(redeemFreeAddressReservation('user1')).resolves.toBe(false)
    expect(prismaMock.cardActivationBonus.update).not.toHaveBeenCalled()
  })

  it('records a redeemed grant when the card has no bonus row yet', async () => {
    vi.mocked(prismaMock.cardActivationBonus.findFirst).mockResolvedValue(null)
    vi.mocked(prismaMock.card.findFirst).mockResolvedValue({
      id: 'card-1'
    } as any)
    vi.mocked(prismaMock.cardActivationBonus.findUnique).mockResolvedValue(null)

    await expect(redeemFreeAddressReservation('user1')).resolves.toBe(true)
    expect(prismaMock.cardActivationBonus.create).toHaveBeenCalledWith({
      data: {
        cardId: 'card-1',
        userId: 'user1',
        kind: 'FREE_ADDRESS',
        status: 'REDEEMED'
      }
    })
  })

  it('does not overwrite a bonus row that already belongs to this account', async () => {
    vi.mocked(prismaMock.cardActivationBonus.findFirst).mockResolvedValue(null)
    vi.mocked(prismaMock.card.findFirst).mockResolvedValue({
      id: 'card-1'
    } as any)
    vi.mocked(prismaMock.cardActivationBonus.findUnique).mockResolvedValue({
      id: 'grant-1',
      userId: 'user1'
    } as any)

    await expect(redeemFreeAddressReservation('user1')).resolves.toBe(true)
    expect(prismaMock.cardActivationBonus.create).not.toHaveBeenCalled()
  })

  it('does not treat another account’s card bonus as redeemed for the caller', async () => {
    vi.mocked(prismaMock.cardActivationBonus.findFirst).mockResolvedValue(null)
    vi.mocked(prismaMock.card.findFirst).mockResolvedValue({
      id: 'card-1'
    } as any)
    vi.mocked(prismaMock.cardActivationBonus.findUnique).mockResolvedValue({
      id: 'grant-1',
      userId: 'previous-holder'
    } as any)

    await expect(redeemFreeAddressReservation('user1')).resolves.toBe(false)
    expect(prismaMock.cardActivationBonus.create).not.toHaveBeenCalled()
  })
})
