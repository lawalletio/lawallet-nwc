// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'
import { http, HttpResponse } from 'msw'
import { server } from '@/tests/mocks/server'

vi.mock('@/lib/config', () => ({
  getConfig: vi.fn(() => ({ isTest: true, isDevelopment: false }))
}))

import {
  isPaidButClosed,
  normalizeSwapStatus
} from '@/lib/integrations/swap-provider'
import { quoteUsdt, shapeOf, wapuProvider } from '@/lib/integrations/wapu'
import {
  bip21For,
  bullBitcoinProvider,
  findOrCreateRecipient
} from '@/lib/integrations/bullbitcoin'

const BB = 'https://api.bullbitcoin.com'
const WAPU = 'https://be-prod.wapu.app'
const CBU = '0000003100010000000001'

describe('normalizeSwapStatus', () => {
  it.each([
    ['Completed', 'COMPLETED'],
    ['executed', 'COMPLETED'],
    ['Canceled', 'FAILED'],
    ['expired', 'EXPIRED'],
    ['Pending', 'PENDING'],
    [null, 'PENDING']
  ])('%s → %s', (raw, expected) => {
    expect(normalizeSwapStatus(raw)).toBe(expected)
  })
})

describe('Wapu quote', () => {
  it('shows direct-fiat total_amount_sats as-is, no premium', async () => {
    let url: URL | undefined
    server.use(
      http.get(`${WAPU}/transactions/direct-fiat/quote`, ({ request }) => {
        url = new URL(request.url)
        return HttpResponse.json({
          amount_ars: 10_000,
          usdt_ars_rate: 1500,
          fee_rate: 0.004,
          total_amount_sats: 9393,
          funding_currency: 'SAT',
          type: 'fast_fiat_transfer'
        })
      }),
      http.post(`${WAPU}/transactions/tentative-amount`, () => {
        throw new Error('legacy tentative-amount must not be called')
      })
    )
    const q = await wapuProvider('k').quote(10_000)
    expect(q).toEqual({
      sats: 9393,
      arsPerBtc: (10_000 / 9393) * 1e8,
      minArs: 10_000
    })
    expect(Object.fromEntries(url!.searchParams)).toEqual({
      amount_ars: '10000',
      type: 'fast_fiat_transfer',
      funding_currency: 'SAT'
    })
  })

  it('refuses a quote without total_amount_sats', async () => {
    server.use(
      http.get(`${WAPU}/transactions/direct-fiat/quote`, () =>
        HttpResponse.json({ usdt_ars_rate: 1500 })
      )
    )
    await expect(wapuProvider('k').quote(10_000)).rejects.toThrow(/no quote/)
  })

  it('reports the CloudFront IP block clearly', async () => {
    server.use(
      http.get(
        `${WAPU}/transactions/direct-fiat/quote`,
        () =>
          new HttpResponse('<html>blocked</html>', {
            status: 403,
            headers: { 'x-cache': 'Error from cloudfront' }
          })
      )
    )
    await expect(wapuProvider('k').quote(10_000)).rejects.toThrow(/firewall/)
  })
})

describe('Wapu createSell', () => {
  it('keeps the tentative deadline, which /funding omits', async () => {
    server.use(
      http.post(`${WAPU}/transactions/direct-fiat/tentatives`, () =>
        HttpResponse.json({
          tentative_id: 't-1',
          status: 'CREATED',
          total_amount_sats: 9393,
          expires_at: '2026-11-17T19:21:08Z'
        })
      ),
      http.post(`${WAPU}/transactions/direct-fiat/tentatives/t-1/funding`, () =>
        HttpResponse.json({
          funding_transaction_id: 'dep-1',
          lightning_pr: 'lnbc1',
          status: 'FUNDING_ISSUED'
        })
      )
    )
    const order = await wapuProvider('k').createSell({
      amountArs: 10_000,
      destination: CBU
    })
    expect(order.externalId).toBe('dep-1')
    expect(order.amountSats).toBe(9393)
    expect(order.expiresAt?.toISOString()).toBe('2026-11-17T19:21:08.000Z')
  })

  it.each([
    ['falls back to the funding amount', { total_amount_sats: 9400 }, 9400],
    ['reports 0 when Wapu states no amount', {}, 0]
  ])('%s without a tentative amount', async (_, extra, expected) => {
    server.use(
      http.post(`${WAPU}/transactions/direct-fiat/tentatives`, () =>
        HttpResponse.json({ tentative_id: 't-2' })
      ),
      http.post(`${WAPU}/transactions/direct-fiat/tentatives/t-2/funding`, () =>
        HttpResponse.json({ lightning_pr: 'lnbc1', ...extra })
      )
    )
    const order = await wapuProvider('k').createSell({
      amountArs: 10_000,
      destination: CBU
    })
    expect(order.amountSats).toBe(expected)
  })
})

describe('Wapu USDT', () => {
  it('quotes the fee-included USDT total via tentative-amount', async () => {
    let body: Record<string, unknown> | undefined
    server.use(
      http.post(
        `${WAPU}/transactions/tentative-amount`,
        async ({ request }) => {
          body = (await request.json()) as Record<string, unknown>
          // Shape per wapu-cli: total_amount = usdt_amount + fee.
          return HttpResponse.json({
            usdt_amount: 6.99,
            fee: 0.14,
            total_amount: 7.13,
            exchange_rate: 1432.5
          })
        }
      ),
      http.get(`${WAPU}/transactions/direct-fiat/quote`, () => {
        throw new Error(
          'direct-fiat quote rejects USDT ("Unsupported network")'
        )
      })
    )
    expect(await quoteUsdt('k', 10_000)).toEqual({
      usdt: 7.13,
      arsPerUsdt: 10_000 / 7.13,
      minArs: 10_000
    })
    expect(body).toEqual({
      amount: 10_000,
      currency_payment: 'ARS',
      currency_taken: 'USDT',
      type: 'fast_fiat_transfer'
    })
  })

  it('refuses a USDT quote without an amount', async () => {
    server.use(
      http.post(`${WAPU}/transactions/tentative-amount`, () =>
        HttpResponse.json({ exchange_rate: 1500 })
      )
    )
    await expect(quoteUsdt('k', 10_000)).rejects.toThrow(/no quote/)
  })

  // Field names as Wapu returned them on a real order (2026-12-09).
  const USDT_ADDR = '0xa1b2c3d4e5a1b2c3d4e5a1b2c3d4e5a1b2c3d4e5'
  const usdtOrder = (funding: Record<string, unknown>) =>
    server.use(
      http.post(`${WAPU}/transactions/direct-fiat/tentatives`, () =>
        HttpResponse.json({
          tentative_id: 't-3',
          funding_amount_usdt: 29.18,
          fee_amount_usdt: 0.12,
          total_amount_usdt: 29.3,
          expires_at: '2026-12-09T19:21:08Z'
        })
      ),
      http.post(`${WAPU}/transactions/direct-fiat/tentatives/t-3/funding`, () =>
        HttpResponse.json(funding)
      )
    )

  it('funds the order with USDT on the picked network', async () => {
    let body: Record<string, unknown> | undefined
    usdtOrder({
      funding_transaction_id: 'dep-3',
      address_destination: USDT_ADDR,
      status: 'FUNDING_ISSUED'
    })
    server.use(
      http.post(
        `${WAPU}/transactions/direct-fiat/tentatives`,
        async ({ request }) => {
          body = (await request.json()) as Record<string, unknown>
          return HttpResponse.json({
            tentative_id: 't-3',
            funding_amount_usdt: 29.18,
            fee_amount_usdt: 0.12,
            total_amount_usdt: 29.3
          })
        }
      )
    )
    const order = await wapuProvider('k').createSell({
      amountArs: 50_000,
      destination: CBU,
      network: 'polygon'
    })
    expect(body).toMatchObject({ funding_method: 'USDT', network: 'POLYGON' })
    // The fee-included total, not funding_amount_usdt (which underpays).
    expect(order).toMatchObject({
      externalId: 'dep-3',
      payinAddress: USDT_ADDR,
      amountUsdt: 29.3,
      amountSats: 0
    })
    expect(order.bolt11).toBeUndefined()
  })

  it.each([
    ['no address', { status: 'FUNDING_ISSUED' }],
    ['a non-EVM address', { address_destination: 'TCZ7Gm6gmZhAFLLZWT12Xw' }]
  ])('refuses a USDT order with %s', async (_, funding) => {
    usdtOrder(funding)
    await expect(
      wapuProvider('k').createSell({
        amountArs: 50_000,
        destination: CBU,
        network: 'arbitrum'
      })
    ).rejects.toThrow(/deposit address/)
  })

  it('refuses a USDT order without the fee-included total', async () => {
    server.use(
      http.post(`${WAPU}/transactions/direct-fiat/tentatives`, () =>
        HttpResponse.json({ tentative_id: 't-6', funding_amount_usdt: 29.18 })
      ),
      http.post(`${WAPU}/transactions/direct-fiat/tentatives/t-6/funding`, () =>
        HttpResponse.json({
          address_destination: USDT_ADDR,
          funding_amount_usdt: 29.18
        })
      )
    )
    await expect(
      wapuProvider('k').createSell({
        amountArs: 50_000,
        destination: CBU,
        network: 'ethereum'
      })
    ).rejects.toThrow(/deposit address or amount/)
  })

  it('logs a USDT reply’s shape without its text', () => {
    expect(
      shapeOf({
        uuid: 't-4',
        total_amount: 7.13,
        alias: 'juan.perez',
        funding: { address: '0xabc', ok: true, list: [{ n: 1 }] },
        none: null
      })
    ).toBe(
      '{uuid:str3,total_amount:7.13,alias:str10,funding:{address:str5,ok:true,list:[{n:1}]},none:null}'
    )
  })

  it('refuses an on-chain Bitcoin pay-in', async () => {
    await expect(
      wapuProvider('k').createSell({
        amountArs: 10_000,
        destination: CBU,
        network: 'bitcoin'
      })
    ).rejects.toThrow(/no on-chain Bitcoin/)
  })
})

describe('Wapu status (order deposit)', () => {
  const swap = { externalId: 'dep-1' }
  const deposit = (
    status: string,
    expires_at: string | null = null,
    tentativeExpiry?: string
  ) =>
    server.use(
      http.get(`${WAPU}/transactions/direct-fiat/tentatives`, () =>
        HttpResponse.json({
          tentatives: tentativeExpiry
            ? [
                {
                  tentative_id: 't-1',
                  status: 'FUNDING_ISSUED',
                  funding_transaction_id: 'dep-1',
                  expires_at: tentativeExpiry
                }
              ]
            : []
        })
      ),
      http.get(`${WAPU}/transactions/my_transactions`, () =>
        HttpResponse.json([
          {
            transaction_id: 'dep-1',
            type: 'deposit',
            status,
            payment_amount: 30.62,
            payment_currency: 'USDT',
            created_at: '2026-11-13 01:49:59',
            expires_at
          }
        ])
      )
    )

  it('reports paid once Wapu has the sats, before any transfer exists', async () => {
    deposit('Completed')
    expect(await wapuProvider('k').status(swap)).toMatchObject({
      status: 'PENDING',
      paid: true
    })
  })

  it('carries Wapu’s own deadline (Argentina time)', async () => {
    deposit('Pending', '2026-11-13 02:19:59')
    const s = await wapuProvider('k').status(swap)
    expect(s).toMatchObject({ status: 'PENDING' })
    expect(s.expiresAt?.toISOString()).toBe('2026-11-13T05:19:59.000Z')
  })

  it('takes the order (tentative) deadline over the invoice’s (UTC)', async () => {
    // Real order: 15-min tentative, deposit left Pending with no expiry.
    deposit('Pending', null, '2026-11-13T05:04:59Z')
    const s = await wapuProvider('k').status(swap)
    expect(s).toMatchObject({ status: 'PENDING' })
    expect(s.expiresAt?.toISOString()).toBe('2026-11-13T05:04:59.000Z')
  })

  it('says USDT, not sats, once a USDT deposit lands', async () => {
    deposit('Completed')
    expect(
      await wapuProvider('k').status({ ...swap, network: 'polygon' })
    ).toMatchObject({
      status: 'PENDING',
      providerStatus: 'USDT received',
      paid: true
    })
  })

  it('follows the bank transfer Wapu names on the executed order', async () => {
    server.use(
      http.get(`${WAPU}/transactions/direct-fiat/tentatives`, () =>
        HttpResponse.json({
          tentatives: [
            {
              tentative_id: 't-1',
              funding_transaction_id: 'dep-1',
              executed_transaction_id: 'fiat-9'
            }
          ]
        })
      ),
      http.get(`${WAPU}/transactions/my_transactions`, () =>
        HttpResponse.json([
          // Same amount and time, but not this order's transfer.
          {
            transaction_id: 'fiat-other',
            type: 'fiat_transfer',
            status: 'Pending',
            payment_amount: 50_000,
            payment_currency: 'ARS',
            created_at: '2026-11-13 01:50:00'
          },
          {
            transaction_id: 'fiat-9',
            type: 'fiat_transfer',
            status: 'Completed',
            payment_amount: 50_000,
            payment_currency: 'ARS',
            created_at: '2026-11-13 01:55:00',
            receipt_image_url: 'https://r/9'
          }
        ])
      )
    )
    expect(
      await wapuProvider('k').status({ ...swap, network: 'polygon' })
    ).toMatchObject({
      status: 'COMPLETED',
      externalId: 'fiat-9',
      receiptUrl: 'https://r/9',
      paid: true
    })
  })

  it.each(['Pending', 'FUNDING_ISSUED', 'Canceled', 'Expired'])(
    'reads a deposit "%s" as unpaid',
    async status => {
      deposit(status)
      const s = await wapuProvider('k').status(swap)
      expect(s.paid).toBeFalsy()
      expect(s.payin).toBeUndefined()
    }
  )

  it.each(['PROCESSING', 'Failed', 'Reversed', ''])(
    'does not read a deposit "%s" as unpaid',
    async status => {
      deposit(status)
      expect(await wapuProvider('k').status(swap)).toMatchObject({
        status: 'PENDING',
        payin: 'unknown'
      })
    }
  )

  it.each([
    ['an empty body', () => new HttpResponse('', { status: 200 })],
    ['a list without the deposit', () => HttpResponse.json([])]
  ])('does not read %s as unpaid', async (_label, answer) => {
    deposit('Pending')
    server.use(http.get(`${WAPU}/transactions/my_transactions`, answer))
    expect(await wapuProvider('k').status(swap)).toMatchObject({
      status: 'PENDING',
      payin: 'unknown'
    })
  })

  /** The order's deposit, and a delivered transfer in the same account. */
  const depositAndTransfer = (depositStatus: string, tentative?: object) =>
    server.use(
      http.get(`${WAPU}/transactions/direct-fiat/tentatives`, () =>
        HttpResponse.json({
          tentatives: tentative
            ? [{ funding_transaction_id: 'dep-1', ...tentative }]
            : []
        })
      ),
      http.get(`${WAPU}/transactions/my_transactions`, () =>
        HttpResponse.json([
          { transaction_id: 'dep-1', type: 'deposit', status: depositStatus },
          {
            transaction_id: 'fiat-1',
            type: 'fiat_transfer',
            status: 'Completed',
            payment_amount: 50_000,
            payment_currency: 'ARS',
            created_at: '2026-11-13 01:55:00',
            receipt_image_url: 'https://r/1'
          }
        ])
      )
    )

  // The account is shared: a transfer Wapu does not name on the order may be
  // another customer's.
  it.each([
    ['Completed', undefined, 'PENDING', 'Sats received'],
    ['Completed', {}, 'PENDING', 'Sats received'],
    ['Completed', { executed_transaction_id: '' }, 'PENDING', 'Sats received'],
    // Named, but not in the list: never another one in its place.
    [
      'Completed',
      { executed_transaction_id: 'fiat-9' },
      'PENDING',
      'Sats received'
    ],
    // Not a bank transfer.
    [
      'Completed',
      { executed_transaction_id: 'dep-1' },
      'PENDING',
      'Sats received'
    ],
    ['PROCESSING', undefined, 'PENDING', 'PROCESSING'],
    ['Pending', undefined, 'PENDING', 'Awaiting transfer'],
    ['Expired', undefined, 'EXPIRED', 'Expired']
  ])(
    'attaches no transfer to a deposit "%s" whose order says %j',
    async (depositStatus, tentative, status, providerStatus) => {
      depositAndTransfer(depositStatus, tentative)
      const s = await wapuProvider('k').status(swap)
      expect(s).toMatchObject({ status, providerStatus })
      expect(s.externalId).toBeUndefined()
      expect(s.receiptUrl).toBeUndefined()
      expect(!!s.paid).toBe(depositStatus === 'Completed')
    }
  )

  it('keeps following a transfer whose id the order already holds', async () => {
    depositAndTransfer('Completed')
    expect(
      await wapuProvider('k').status({ externalId: 'fiat-1' })
    ).toMatchObject({
      status: 'COMPLETED',
      externalId: 'fiat-1',
      receiptUrl: 'https://r/1',
      paid: true
    })
  })

  describe('a paid order Wapu names no transfer for', () => {
    const hoursAgo = (n: number) => new Date(Date.now() - n * 3600_000)

    it.each([
      ['Completed', 'Transfer to be reviewed'],
      ['PROCESSING', 'Transfer to be reviewed'],
      ['Pending', 'Transfer to be reviewed'],
      // Says more than "to be reviewed", and is reviewed all the same.
      ['Failed', 'Failed']
    ])(
      'is left open for review after a few hours, with a deposit "%s"',
      async (depositStatus, providerStatus) => {
        depositAndTransfer(depositStatus)
        const s = await wapuProvider('k').status({
          ...swap,
          paidAt: hoursAgo(5)
        })
        expect(s).toMatchObject({ status: 'PENDING', providerStatus })
        expect(
          isPaidButClosed({
            status: s.status,
            providerStatus: s.providerStatus,
            paidAt: hoursAgo(5)
          })
        ).toBe(true)
        expect(s.receiptUrl).toBeUndefined()
      }
    )

    it('waits first: the transfer can take a couple of hours', async () => {
      depositAndTransfer('Completed')
      expect(
        await wapuProvider('k').status({ ...swap, paidAt: hoursAgo(3) })
      ).toMatchObject({ status: 'PENDING', providerStatus: 'Sats received' })
    })

    it('completes once Wapu names it, however late', async () => {
      depositAndTransfer('Completed', { executed_transaction_id: 'fiat-1' })
      expect(
        await wapuProvider('k').status({ ...swap, paidAt: hoursAgo(50) })
      ).toMatchObject({ status: 'COMPLETED', externalId: 'fiat-1' })
    })
  })

  it('does not read as unpaid an executed order whose transfer is not listed yet', async () => {
    deposit('Pending')
    server.use(
      http.get(`${WAPU}/transactions/direct-fiat/tentatives`, () =>
        HttpResponse.json({
          tentatives: [
            {
              funding_transaction_id: 'dep-1',
              executed_transaction_id: 'fiat-9'
            }
          ]
        })
      )
    )
    expect(await wapuProvider('k').status(swap)).toMatchObject({
      status: 'PENDING',
      payin: 'unknown'
    })
  })

  it('expires an unpaid deposit Wapu dropped', async () => {
    deposit('Canceled')
    expect(await wapuProvider('k').status(swap)).toMatchObject({
      status: 'EXPIRED',
      providerStatus: 'Canceled'
    })
  })
})

describe('Bull Bitcoin', () => {
  it('reuses an existing recipient with the same CBU', async () => {
    const methods: string[] = []
    server.use(
      http.post(`${BB}/ak/api-recipients`, async ({ request }) => {
        const body = (await request.json()) as { method: string }
        methods.push(body.method)
        return HttpResponse.json({
          result: { elements: [{ recipientId: 'r1', claveUniform: CBU }] }
        })
      })
    )
    expect(await findOrCreateRecipient('k', CBU, 'Ana')).toBe('r1')
    expect(methods).toEqual(['listRecipientsFiat'])
  })

  it('recovers from a concurrent duplicate (ERR_RCP_409)', async () => {
    let lists = 0
    server.use(
      http.post(`${BB}/ak/api-recipients`, async ({ request }) => {
        const body = (await request.json()) as { method: string }
        if (body.method === 'createRecipientFiat') {
          return HttpResponse.json({
            error: {
              message: '409',
              data: { apiError: { code: 'ERR_RCP_409' } }
            }
          })
        }
        lists += 1
        return HttpResponse.json({
          result: {
            elements:
              lists > 1 ? [{ recipientId: 'r2', claveUniform: CBU }] : []
          }
        })
      })
    )
    expect(await findOrCreateRecipient('k', CBU, 'Ana')).toBe('r2')
  })

  it('sells to a CBU and converts the BTC pay-in to sats', async () => {
    let sentKey: string | null = null
    server.use(
      http.post(`${BB}/ak/api-recipients`, () =>
        HttpResponse.json({
          result: { elements: [{ recipientId: 'r1', claveUniform: CBU }] }
        })
      ),
      http.post(`${BB}/ak/api-orders`, ({ request }) => {
        sentKey = request.headers.get('x-api-key')
        return HttpResponse.json({
          result: {
            element: {
              orderId: 'o1',
              lightningInvoice: 'lnbc1',
              payinAmount: 0.00012345,
              payinCurrency: 'BTC',
              orderStatus: 'Pending'
            }
          }
        })
      })
    )
    const order = await bullBitcoinProvider('secret-key').createSell({
      amountArs: 20_000,
      destination: CBU,
      holderName: 'Ana'
    })
    expect(sentKey).toBe('secret-key')
    expect(order).toMatchObject({
      externalId: 'o1',
      bolt11: 'lnbc1',
      amountSats: 12_345
    })
  })

  const onchainOrder = (element: Record<string, unknown>) => {
    const sent: Record<string, unknown>[] = []
    server.use(
      http.post(`${BB}/ak/api-recipients`, () =>
        HttpResponse.json({
          result: { elements: [{ recipientId: 'r1', claveUniform: CBU }] }
        })
      ),
      http.post(`${BB}/ak/api-orders`, async ({ request }) => {
        sent.push(((await request.json()) as { params: never }).params)
        return HttpResponse.json({
          result: {
            element: {
              orderId: 'o2',
              bitcoinAddress: 'bc1qdeposit',
              payinAmount: 0.0012,
              payinCurrency: 'BTC',
              orderStatus: 'Pending',
              ...element
            }
          }
        })
      })
    )
    return sent
  }

  it('sells on-chain with a plain BIP21 when payjoin is off', async () => {
    const sent = onchainOrder({})
    const order = await bullBitcoinProvider('k').createSell({
      amountArs: 20_000,
      destination: CBU,
      network: 'bitcoin'
    })
    expect(sent[0]).toEqual({
      recipientId: 'r1',
      bitcoinNetwork: 'bitcoin',
      fiatAmount: 20_000
    })
    expect(order).toMatchObject({
      externalId: 'o2',
      payinAddress: 'bc1qdeposit',
      bip21: 'bitcoin:bc1qdeposit?amount=0.0012',
      amountSats: 120_000
    })
    expect(order.bolt11).toBeUndefined()
  })

  it('asks for payjoin and keeps Bull’s pj= URI verbatim', async () => {
    const uri =
      'bitcoin:bc1qdeposit?amount=0.0012&pj=HTTPS://PJ.BULLBITCOIN.COM/AbC'
    const sent = onchainOrder({ bip21URI: uri })
    const order = await bullBitcoinProvider('k').createSell({
      amountArs: 20_000,
      destination: CBU,
      network: 'bitcoin',
      payjoin: true
    })
    expect(sent[0]).toMatchObject({ usePayjoin: true })
    expect(order.bip21).toBe(uri)
  })

  it('builds its own BIP21 when Bull returns no bitcoin: URI', async () => {
    onchainOrder({ bip21URI: 'not-a-uri' })
    const order = await bullBitcoinProvider('k').createSell({
      amountArs: 20_000,
      destination: CBU,
      network: 'bitcoin'
    })
    expect(order.bip21).toBe('bitcoin:bc1qdeposit?amount=0.0012')
  })

  it('refuses an order without an id, or a Lightning one without an invoice', async () => {
    onchainOrder({ orderId: undefined })
    await expect(
      bullBitcoinProvider('k').createSell({
        amountArs: 1,
        destination: CBU,
        network: 'bitcoin'
      })
    ).rejects.toThrow(/no order/)
    onchainOrder({})
    await expect(
      bullBitcoinProvider('k').createSell({ amountArs: 1, destination: CBU })
    ).rejects.toThrow(/without an invoice/)
  })

  it('refuses an on-chain order without an address', async () => {
    onchainOrder({ bitcoinAddress: undefined })
    await expect(
      bullBitcoinProvider('k').createSell({
        amountArs: 1,
        destination: CBU,
        network: 'bitcoin'
      })
    ).rejects.toThrow(/without an address/)
  })

  it('bip21For trims the BTC amount', () => {
    expect(bip21For('bc1q', 100_000_000)).toBe('bitcoin:bc1q?amount=1')
    expect(bip21For('bc1q', 1)).toBe('bitcoin:bc1q?amount=0.00000001')
  })

  // Shapes copied from real getOrderSummary responses.
  const summary = (element: Record<string, unknown>) =>
    server.use(
      http.post(`${BB}/ak/api-orders`, () =>
        HttpResponse.json({ result: { element } })
      )
    )
  const order = { externalId: 'o1', amountArs: 20_000, createdAt: new Date() }

  it('expires an unpaid order past its payment deadline', async () => {
    summary({
      orderStatus: 'Payment deadline expired',
      payinStatus: 'Not started',
      confirmationDeadline: '2026-11-15T00:06:35.214Z'
    })
    expect(await bullBitcoinProvider('k').status(order)).toEqual({
      status: 'EXPIRED',
      providerStatus: 'Payment deadline expired',
      paid: false,
      expiresAt: new Date('2026-11-15T00:06:35.214Z')
    })
  })

  it('reports the sats as paid while the bank transfer is in progress', async () => {
    summary({ orderStatus: 'In progress', payinStatus: 'Completed' })
    expect(await bullBitcoinProvider('k').status(order)).toMatchObject({
      status: 'PENDING',
      paid: true
    })
  })

  it('counts a broadcast on-chain payin as paid, but not a Lightning one', async () => {
    summary({
      orderStatus: 'In progress',
      payinStatus: 'Awaiting confirmation'
    })
    expect(
      await bullBitcoinProvider('k').status({ ...order, network: 'bitcoin' })
    ).toMatchObject({ status: 'PENDING', paid: true })
    expect(await bullBitcoinProvider('k').status(order)).toMatchObject({
      paid: false
    })
    summary({ orderStatus: 'In progress', payinStatus: 'Awaiting payment' })
    expect(
      await bullBitcoinProvider('k').status({ ...order, network: 'bitcoin' })
    ).toMatchObject({ paid: false })
  })

  it('asks Bull Bitcoin to re-check the order, and reads the cached one if it refuses', async () => {
    const methods: string[] = []
    server.use(
      http.post(`${BB}/ak/api-orders`, async ({ request }) => {
        const { method } = (await request.json()) as { method: string }
        methods.push(method)
        // refreshOrderSummary answers with the order itself, not in `element`.
        return HttpResponse.json({
          result: { orderStatus: 'In progress', payinStatus: 'In progress' }
        })
      })
    )
    expect(
      await bullBitcoinProvider('k').status({ ...order, network: 'bitcoin' })
    ).toMatchObject({ status: 'PENDING', paid: true })
    expect(methods).toEqual(['refreshOrderSummary'])

    methods.length = 0
    server.use(
      http.post(`${BB}/ak/api-orders`, async ({ request }) => {
        const { method } = (await request.json()) as { method: string }
        methods.push(method)
        return method === 'refreshOrderSummary'
          ? HttpResponse.json({ error: { message: 'nope' } })
          : HttpResponse.json({
              result: {
                element: {
                  orderStatus: 'In progress',
                  payinStatus: 'Awaiting payment'
                }
              }
            })
      })
    )
    expect(
      await bullBitcoinProvider('k').status({ ...order, network: 'bitcoin' })
    ).toMatchObject({ paid: false })
    expect(methods).toEqual(['refreshOrderSummary', 'getOrderSummary'])
  })

  // Only the first two say that nobody has paid.
  it.each([
    ['Not started', undefined],
    ['Awaiting payment', undefined],
    ['In progress', 'started'],
    ['Under review', 'started'],
    ['Rejected', 'started'],
    ['Unknown', 'unknown'],
    ['A new state', 'unknown'],
    [undefined, 'unknown']
  ])('reads payin status %s as payin %s', async (payin, read) => {
    summary({ orderStatus: 'In progress', payinStatus: payin })
    const answer = await bullBitcoinProvider('k').status(order)
    expect(answer.paid).toBe(false)
    expect(answer.payin).toBe(read)
  })

  it('completes, and treats a dropped unpaid order as expired', async () => {
    summary({ orderStatus: 'Completed', payinStatus: 'Completed' })
    expect(await bullBitcoinProvider('k').status(order)).toMatchObject({
      status: 'COMPLETED',
      paid: true
    })
    summary({ orderStatus: 'Canceled', payinStatus: 'Not started' })
    expect(await bullBitcoinProvider('k').status(order)).toMatchObject({
      status: 'EXPIRED'
    })
  })

  it('refuses an alias (needs a CBU/CVU)', async () => {
    await expect(
      bullBitcoinProvider('k').createSell({
        amountArs: 1,
        destination: 'mi.alias'
      })
    ).rejects.toThrow(/CBU/)
  })

  it('turns a timeout or network failure into a clear 503', async () => {
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(new DOMException('aborted', 'TimeoutError'))
      .mockRejectedValueOnce(new TypeError('fetch failed'))
    await expect(bullBitcoinProvider('k').quote(1000)).rejects.toMatchObject({
      statusCode: 503,
      message: "Bull Bitcoin didn't respond in time. Please try again."
    })
    await expect(bullBitcoinProvider('k').quote(1000)).rejects.toMatchObject({
      statusCode: 503,
      message: "Couldn't reach Bull Bitcoin. Please try again."
    })
    spy.mockRestore()
  })

  it('surfaces min/max limits as a validation error', async () => {
    server.use(
      http.post(`${BB}/ak/api-orders`, () =>
        HttpResponse.json({
          error: {
            message: 'limit',
            data: {
              reason: {
                limit: {
                  amount: 5000,
                  currencyCode: 'ARS',
                  conditionalOperator: 'GREATER_THAN_OR_EQUAL'
                }
              }
            }
          }
        })
      ),
      http.post(`${BB}/ak/api-recipients`, () =>
        HttpResponse.json({
          result: { elements: [{ recipientId: 'r1', claveUniform: CBU }] }
        })
      )
    )
    await expect(
      bullBitcoinProvider('k').createSell({ amountArs: 1, destination: CBU })
    ).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringMatching(/minimum amount is 5000 ARS/)
    })
  })

  it.each([401, 403])('says the API key was rejected on a %i', async status => {
    server.use(
      http.post(`${BB}/ak/api-users`, () =>
        HttpResponse.json({ error: { message: 'nope' } }, { status })
      )
    )
    await expect(bullBitcoinProvider('k').test()).rejects.toThrow(
      'Bull Bitcoin rejected the API key'
    )
  })

  it('reports the status of a failure that is not JSON', async () => {
    server.use(
      http.post(`${BB}/ak/api-users`, () =>
        HttpResponse.text('<html>Bad gateway</html>', { status: 502 })
      )
    )
    await expect(bullBitcoinProvider('k').test()).rejects.toThrow('HTTP 502')
  })

  it('names the connected account, and still connects without one', async () => {
    let element: unknown = { email: 'ops@example.com' }
    server.use(
      http.post(`${BB}/ak/api-users`, () =>
        HttpResponse.json({ result: { element } })
      )
    )
    expect(await bullBitcoinProvider('k').test()).toBe(
      'Connected as ops@example.com'
    )
    element = {}
    expect(await bullBitcoinProvider('k').test()).toBe(
      'Connected to Bull Bitcoin'
    )
  })

  describe('a recipient that is not listed', () => {
    /** An empty list, and `create` as the answer to adding the account. */
    function creating(create: object) {
      const sent: any[] = []
      server.use(
        http.post(`${BB}/ak/api-recipients`, async ({ request }) => {
          const body = (await request.json()) as any
          if (body.method !== 'createRecipientFiat')
            return HttpResponse.json({
              result: {
                elements: [
                  { recipientId: 'old', claveUniform: CBU, isArchived: true }
                ]
              }
            })
          sent.push(body.params.element)
          return HttpResponse.json(create)
        })
      )
      return sent
    }

    it('is added for the CBU and the holder', async () => {
      const sent = creating({ result: { element: { recipientId: 'r9' } } })

      expect(await findOrCreateRecipient('k', CBU, 'Ana')).toBe('r9')
      expect(sent).toEqual([
        expect.objectContaining({ claveUniform: CBU, name: 'Ana' })
      ])
    })

    it.each([
      ['Ana', 'Ana'],
      [undefined, 'lawallet user']
    ])('is added under the holder %s of the order', async (holder, name) => {
      const sent = creating({ result: { element: { recipientId: 'r9' } } })
      let order: any
      server.use(
        http.post(`${BB}/ak/api-orders`, async ({ request }) => {
          order = ((await request.json()) as any).params
          return HttpResponse.json({
            result: {
              element: {
                orderId: 'o1',
                lightningInvoice: 'lnbc1',
                payinAmount: 0.0001,
                payinCurrency: 'BTC'
              }
            }
          })
        })
      )

      await bullBitcoinProvider('k').createSell({
        amountArs: 20_000,
        destination: CBU,
        holderName: holder
      })

      expect(sent[0]).toMatchObject({ claveUniform: CBU, name })
      // The money goes to the recipient that was just added.
      expect(order.recipientId).toBe('r9')
    })

    it('stops the order when it comes back without an id', async () => {
      creating({ result: { element: {} } })

      await expect(findOrCreateRecipient('k', CBU, 'Ana')).rejects.toThrow(
        'did not return the recipient'
      )
    })

    it('says so when the account is archived there', async () => {
      creating({
        error: { message: '409', data: { apiError: { code: 'ERR_RCP_409' } } }
      })

      await expect(findOrCreateRecipient('k', CBU, 'Ana')).rejects.toThrow(
        /archived/
      )
    })

    it('passes any other refusal on', async () => {
      creating({ error: { message: 'Invalid CBU' } })

      await expect(findOrCreateRecipient('k', CBU, 'Ana')).rejects.toThrow(
        'Bull Bitcoin: Invalid CBU'
      )
    })
  })
})

describe('Wapu errors and connection test', () => {
  const answer = (body: object, status: number) =>
    server.use(
      http.get(`${WAPU}/transactions/direct-fiat/quote`, () =>
        HttpResponse.json(body, { status })
      )
    )

  it.each([
    [422, { detail: 'Amount too low' }, 400, 'Wapu: Amount too low'],
    [401, { message: 'Bad key' }, 503, 'Wapu: Bad key'],
    [500, {}, 503, 'Wapu: HTTP 500']
  ])(
    'blames the request on a %i only when it was the request',
    async (status, body, statusCode, message) => {
      answer(body, status)

      await expect(wapuProvider('k').quote(10_000)).rejects.toMatchObject({
        statusCode,
        message
      })
    }
  )

  it('refuses an order under the minimum without asking Wapu', async () => {
    await expect(
      wapuProvider('k').createSell({ amountArs: 1, destination: CBU })
    ).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringMatching(/minimum/)
    })
  })

  it('reports the live rate when the connection works', async () => {
    answer({ total_amount_sats: 10_000 }, 200)

    // 10,000 ARS for 10,000 sats.
    expect(await wapuProvider('k').test()).toBe(
      'Connected — 1 sat ≈ ARS 1.0000'
    )
  })
})
