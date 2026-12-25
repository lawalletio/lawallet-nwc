// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/prisma', () => ({ prisma: {} }))

import { parseExactPaymentInvoice } from '@/lib/invoice-utils'
import { decodeInvoice } from '@/lib/invoice-lookup'
import { ValidationError } from '@/types/server/errors'

/**
 * Fixed, signed invoices with the values a full BOLT 11 decode gives for them.
 * They pin what the money path reads from an invoice (amount, payment hash,
 * expiry, description hash, final timeout) and the node key recovered from its
 * signature, independently of the library that does the decoding.
 *
 * `SPEC` is the BOLT 11 specification's own 2500 µBTC test vector. The others
 * are signed with the specification's published test key, so every one
 * recovers to the same node key.
 */
const NODE_KEY =
  '03e7156ae33b0a208d0744199163177e909e80176e55d97a2f221ede0f934dd9ad'

const SPEC =
  'lnbc2500u1pvjluezpp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdq5xysxxatsyp3k7enxv4jsxqzpuaztrnwngzn3kdzw5hydlzf03qdgm2hdq27cqv3agm2awhz5se903vruatfhq77w3ls4evs3ch9zw97j25emudupq63nyw24cg27h2rspfj9srp'
const SATS_21 =
  'lnbc210n1p5n8s6qpp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygssp5yg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3qdq2vdhkven9v5xqzjc9qypqsqcqpfp5rwq6enl5ut8h8qn5er90cvm603weqnln06gq5276ttvy2dtpyhp44teh38awannv6k6v2h64lttshsmjv0j279t8y834k8k5ez0vcppwsexf'
const MSAT_PRECISE =
  'lnbc1234567890p1p5n8s6qpp5xvenxvenxvenxvenxvenxvenxvenxvenxvenxvenxvenxvenxvessp5g3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zqhp5242424242424242424242424242424242424242424242424242sxqyz5vq9qypqsqcqpfs47ql6wfayednqajzvudyfw42rjxl9sa0rxc5s8wfz4cjrwtaj6zuanjhdex2ajjwf9msuqdhlqr60lf6w6gmxklc5nmsdg5sa57slcpk32uap'
// Carries an explicit payee (`n`) field that matches the signer.
const TESTNET_WITH_PAYEE =
  'lntb50u1p5n8s6qpp5venxvenxvenxvenxvenxvenxvenxvenxvenxvenxvenxvenxvenqsp5wamhwamhwamhwamhwamhwamhwamhwamhwamhwamhwamhwamhwamsdqvw3jhxarwv46qnp4q0n326hr8v9zprg8gsvezcch06gfaqqhde2aj730yg0durunfhv66xqrrss9qypqsqcqpfzr4596qzfze6s7nlsumnsrrvn7rw7lfjwmheyq737hkmfg95xmezgun36mpx0s7s8lmrftahycrh3uhtq2q9xp25ydeg0yhyjmrurrqpdkth3e'
const ZERO_AMOUNT =
  'lnbc1p5n8s6qpp53zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyqsp5nxvenxvenxvenxvenxvenxvenxvenxvenxvenxvenxvenxvenxvsdqsv9h8jgrpd4hh2mn5xqrrss9qypqsqcqpf0dd57n45kr28l6ankh0mj7v6q28ydlqkuzd280yu8ck3q5x65sysvjjakcdr2ush9n6xawx3ls2jyeyax8rsegtq96nvp5d0r2d2deqqcafvqd'

// The four below share one body (21 sats, payment hash aa…aa) and differ in
// the part named: no expiry field; a payee field naming a key that did not
// sign; the same signature with its high-S form; a recovery id of 4.
const NO_EXPIRY =
  'lnbc210000p1p5n8s6qpp5424242424242424242424242424242424242424242424242424qsp5hwamhwamhwamhwamhwamhwamhwamhwamhwamhwamhwamhwamhwasdqvve5hsar4wfjs459ylllw9xdw3u70cn45vmud9k6zg8e7r9p8axms2p50g7q74d08zacqkls53yrqlusx6v0a875cz5dmjfr6jvpyvugwr02av6pllnspmajs4d'
const NO_PAYMENT_HASH =
  'lnbc210000p1p5n8s6qsp5hwamhwamhwamhwamhwamhwamhwamhwamhwamhwamhwamhwamhwasdqvve5hsar4wfjsxqzjcef98srxkg8ca9pck7w925xhj9nzre8htl4uf244j7vtq8306k2p3de0vvk9kh3hd4r6yadgdpxcdhdh42t9845pqssfnsusu6zcvh9sq76xtuq'
const WRONG_PAYEE =
  'lnbc210000p1p5n8s6qpp5424242424242424242424242424242424242424242424242424qsp5hwamhwamhwamhwamhwamhwamhwamhwamhwamhwamhwamhwamhwasdqvve5hsar4wfjsnp4qgg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zxqzjcd3skhmkrz0aprxdyxju5t0lrzrrpcmghmelvcd6hadhz2cgczn2rm9tkye24twnzg5v8ppaqxgq7509egc6qv6gy9lsrcypjz9ug38sq9tptjy'
const HIGH_S =
  'lnbc210000p1p5n8s6qpp5424242424242424242424242424242424242424242424242424qsp5hwamhwamhwamhwamhwamhwamhwamhwamhwamhwamhwamhwamhwasdqvve5hsar4wfjsxqzjce7dgdxjmwcl366nq8qckqv2l26y3vxkrnsm9f8smxtjd7r49x6gerk7fa07jh2vq5kp8xt8lvhdxx6rlavhatx8dksny69dyg9xcndcqgtpvtg'
const BAD_RECOVERY_ID =
  'lnbc210000p1p5n8s6qpp5424242424242424242424242424242424242424242424242424qsp5hwamhwamhwamhwamhwamhwamhwamhwamhwamhwamhwamhwamhwasdqvve5hsar4wfjsxqzjce7dgdxjmwcl366nq8qckqv2l26y3vxkrnsm9f8smxtjd7r49x6gkufpkzspdg4nltf7ce5cqngjek53w7xmdntajs7vc2j8g3m5t0zsyascdul'

// An expiry field of nine words: the deadline is past the last instant a Date
// can hold.
const OVERSIZED_EXPIRY =
  'lnbc10u1p424dgrpp56guusscjysjkm7ydwsvuewz604kargzclv7lvht0tk289mt4x3usxqflllllllllg4tjx8vcrprpwmsmdqg2cv2zljqtz04l3mnewhnzgshlj67kd3fhdumq4qlsfj7w6wq0hlsppj8klahr74xe7p7zwpywgc02yjhf68cphjzemq'
// A data part of 103 words, one short of a whole signature.
const SHORT_SIGNATURE =
  'lnbc1yrlwqa47pc8230c4f6hykxl9uws0hsnnj5gvcphf2kmf9xh0hrfxwlthtwcezy02mn03gxed52d3j5k7as4hdde8s2kez24mtsqqetqtrdagj'
// Two description hashes: ff5aba0b… first, 085ba657… second.
const TWO_DESCRIPTION_HASHES =
  'lnbc10u1p4ju8sapp5kvvnjar28r844skl2zjug6ktn6ay578xlpdvfas9nqpsl4g3pjzsxqzjchp5ladt5z6m743e5s6s9vw4ze2ea2kphl33ddell2vcappwz4rmlx9qhp5ppd6v4u33r7m3njzzenhadkv8a0ckgq56saual52e3me0fapjjzseh3cv3qv7qdlw8f8ndy0xeww6l760tm6mvs07devplsgflq202zs24csmdmx57m9w6te6l46gucfpe6muzr7jk0vxeeqrsawc4ex4lgqcscx60'
// The payment hash field ends in padding bits that are not zero.
const NONZERO_PADDING =
  'lnbc10u1pj46840xqzjcpp5sp7l73vmh3sz0gu0mryqp5n6lycncshfcta38f8utxlu4ha4pxyj9a6v6s5x76zc42t0z7gfelp4lk5rdpjd0lat9l8lma29e2ue24s9auejgemzz3k9eav3q6em3qgsc9d8e6hehx34d05mranzvmfm66qpz8quyg'
// The two below are signed with the same key: a fallback address too short
// for its version; timestamp 0 with expiry 0.
const BAD_FALLBACK =
  'lnbc210000p1p5n8s6qpp5424242424242424242424242424242424242424242424242424qsp5hwamhwamhwamhwamhwamhwamhwamhwamhwamhwamhwamhwamhwasdqvve5hsar4wfjsxqzjcfqx3qypqx0j8r0phw8mw8rfuahtzngfhkvjs0fcu6efqdkzahymtuxs8z0yrnvf8uht7xdy2qhatxx7mmq3r926fs30r7ceknhldkpewwxrcv4usqx830nv'
const EPOCH_ZERO =
  'lnbc210000p1qqqqqqqpp5424242424242424242424242424242424242424242424242424qsp5hwamhwamhwamhwamhwamhwamhwamhwamhwamhwamhwamhwamhwasdqvve5hsar4wfjsxqpq5zjsjsz8zj76rpazu4z85dzvz2vz73h0du3vhe00rwk5mvvxwkl4yqgck72hufx77nau6uxvfhslscgkznwcnpclu37td2pm6zpmf6cpl0w053'

describe('parseExactPaymentInvoice on fixed invoices', () => {
  it.each([
    [
      'the BOLT 11 specification vector',
      SPEC,
      {
        paymentHash:
          '0001020304050607080900010203040506070809000102030405060708090102',
        amountMsats: 250_000_000,
        expiresAt: 1_496_314_718_000,
        descriptionHash: null,
        minFinalCltvBlocks: 18
      }
    ],
    [
      '21 sats with a 10 minute expiry',
      SATS_21,
      {
        paymentHash: '11'.repeat(32),
        amountMsats: 21_000,
        expiresAt: 1_765_000_600_000,
        descriptionHash: null,
        minFinalCltvBlocks: 18
      }
    ],
    [
      'an amount that is not a whole number of sats, with a description hash',
      MSAT_PRECISE,
      {
        paymentHash: '33'.repeat(32),
        amountMsats: 123_456_789,
        expiresAt: 1_765_086_400_000,
        descriptionHash: '55'.repeat(32),
        minFinalCltvBlocks: 18
      }
    ],
    [
      'a testnet invoice that names its payee',
      TESTNET_WITH_PAYEE,
      {
        paymentHash: '66'.repeat(32),
        amountMsats: 5_000_000,
        expiresAt: 1_765_003_600_000,
        descriptionHash: null,
        minFinalCltvBlocks: 18
      }
    ]
  ])('reads %s', (_name, invoice, expected) => {
    expect(parseExactPaymentInvoice(invoice)).toEqual(expected)
  })

  it('refuses an invoice without an amount', () => {
    expect(() => parseExactPaymentInvoice(ZERO_AMOUNT)).toThrow(
      'Lightning invoice must contain a positive exact amount'
    )
  })

  it('refuses an invoice without an expiry field', () => {
    expect(() => parseExactPaymentInvoice(NO_EXPIRY)).toThrow(
      'Lightning invoice expiry is missing or invalid'
    )
  })

  it('refuses a correctly signed invoice that carries no payment hash', () => {
    expect(() => parseExactPaymentInvoice(NO_PAYMENT_HASH)).toThrow(
      'Lightning invoice payment hash is missing or invalid'
    )
  })

  it('refuses an expiry past the last instant a Date can hold', () => {
    expect(() => parseExactPaymentInvoice(OVERSIZED_EXPIRY)).toThrow(
      'Lightning invoice expiry is missing or invalid'
    )
  })

  it('refuses a data part too short to hold a signature', () => {
    expect(() => parseExactPaymentInvoice(SHORT_SIGNATURE)).toThrow(
      'Invalid Lightning invoice'
    )
  })

  it('refuses a field whose padding bits are not zero', () => {
    expect(() => parseExactPaymentInvoice(NONZERO_PADDING)).toThrow(
      'Invalid Lightning invoice'
    )
  })

  // LND and Core Lightning both keep the first of a repeated field.
  it('reads the first of two description hashes', () => {
    expect(
      parseExactPaymentInvoice(TWO_DESCRIPTION_HASHES).descriptionHash
    ).toBe('ff5aba0b5bf5639a43502b1d516559eaac1bfe316b73ffa998e842e1547bf98a')
  })

  it('reads an invoice whose fallback address is malformed', () => {
    expect(parseExactPaymentInvoice(BAD_FALLBACK)).toEqual({
      paymentHash: 'aa'.repeat(32),
      amountMsats: 21_000,
      expiresAt: 1_765_000_600_000,
      descriptionHash: null,
      minFinalCltvBlocks: 18
    })
  })

  it('reads timestamp 0 with expiry 0 as a deadline long past', () => {
    expect(parseExactPaymentInvoice(EPOCH_ZERO).expiresAt).toBe(0)
  })

  it('reads an invoice signed with a high-S signature', () => {
    expect(parseExactPaymentInvoice(HIGH_S)).toEqual({
      paymentHash: 'aa'.repeat(32),
      amountMsats: 21_000,
      expiresAt: 1_765_000_600_000,
      descriptionHash: null,
      minFinalCltvBlocks: 18
    })
  })

  it.each([
    ['names a payee that did not sign it', WRONG_PAYEE],
    ['carries an impossible recovery id', BAD_RECOVERY_ID]
  ])('refuses an invoice that %s', (_name, invoice) => {
    expect(() => parseExactPaymentInvoice(invoice)).toThrow(
      'Invalid Lightning invoice'
    )
  })

  it('refuses an invoice whose signature bytes were altered', () => {
    // Swapping two characters inside the signature breaks the checksum.
    const at = SATS_21.length - 20
    const altered =
      SATS_21.slice(0, at) +
      SATS_21[at + 1] +
      SATS_21[at] +
      SATS_21.slice(at + 2)
    expect(altered).not.toBe(SATS_21)
    expect(() => parseExactPaymentInvoice(altered)).toThrow(
      'Invalid Lightning invoice'
    )
  })
})

describe('decodeInvoice on fixed invoices', () => {
  it.each([
    ['the specification vector', SPEC],
    ['a mainnet invoice', SATS_21],
    ['an invoice with a description hash', MSAT_PRECISE],
    ['an invoice that names its payee', TESTNET_WITH_PAYEE],
    ['an invoice without an amount', ZERO_AMOUNT],
    ['an invoice without an expiry field', NO_EXPIRY],
    ['an invoice signed with a high-S signature', HIGH_S]
  ])('recovers the signing node key of %s', (_name, invoice) => {
    expect(decodeInvoice(invoice).payeeNodeKey).toBe(NODE_KEY)
  })

  it('accepts the uppercase form a QR code carries', () => {
    expect(decodeInvoice(SATS_21.toUpperCase()).payeeNodeKey).toBe(NODE_KEY)
  })

  it.each([
    ['names a payee that did not sign it', WRONG_PAYEE],
    ['carries an impossible recovery id', BAD_RECOVERY_ID]
  ])('refuses an invoice that %s', (_name, invoice) => {
    expect(() => decodeInvoice(invoice)).toThrow(/^Invalid Lightning invoice/)
  })

  // Every rejection is a 400 for the admin lookup, never a raw throw.
  it.each([
    ['names a payee that did not sign it', WRONG_PAYEE],
    ['carries an impossible recovery id', BAD_RECOVERY_ID],
    ['has an expiry past the last instant a Date can hold', OVERSIZED_EXPIRY],
    ['is too short to hold a signature', SHORT_SIGNATURE],
    ['has padding bits that are not zero', NONZERO_PADDING],
    ['is not an invoice', 'lnbc1notaninvoice']
  ])('answers a validation error when the invoice %s', (_name, invoice) => {
    expect(() => decodeInvoice(invoice)).toThrow(ValidationError)
  })
})
