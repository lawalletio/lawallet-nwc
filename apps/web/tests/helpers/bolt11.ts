import crypto from 'node:crypto'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { bech32, utils } from '@scure/base'

const NETWORKS = {
  bitcoin: 'bc',
  testnet: 'tb',
  signet: 'tbs',
  regtest: 'bcrt'
} as const
const TAGS = {
  payment_hash: 1,
  expiry: 6,
  description: 13,
  payment_secret: 16,
  min_final_cltv_expiry: 24,
  description_hash: 23
} as const

/** A non-negative integer as big-endian 5-bit words, left-padded to `length`. */
function intWords(value: number, length = 1): number[] {
  const words: number[] = []
  for (let rest = value; rest > 0; rest = Math.floor(rest / 32)) {
    words.unshift(rest % 32)
  }
  return [...Array(Math.max(0, length - words.length)).fill(0), ...words]
}

/**
 * A real, signed bolt11 invoice with its preimage. `ageSeconds` backdates the
 * timestamp so expiry can be exercised without faking the clock;
 * `expirySeconds: null` leaves the optional expiry field out.
 */
export function signedInvoice({
  sats = 1000,
  msats,
  expirySeconds = 3600,
  ageSeconds = 0,
  finalCltvBlocks,
  network = 'bitcoin',
  description = 'withdraw link test',
  descriptionHash
}: {
  sats?: number | null
  msats?: string
  expirySeconds?: number | null
  ageSeconds?: number
  /** `min_final_cltv_expiry`, one tag per value; left out when absent. */
  finalCltvBlocks?: number | number[] | null
  network?: keyof typeof NETWORKS
  description?: string
  /** Replaces the description, as BOLT 11 allows only one of the two. */
  descriptionHash?: string
} = {}) {
  const preimage = crypto.randomBytes(32)
  const paymentHash = crypto.createHash('sha256').update(preimage).digest('hex')
  const amountMsats =
    msats !== undefined
      ? BigInt(msats)
      : sats === null
        ? null
        : BigInt(sats) * BigInt(1000)
  // The amount is written in pico-bitcoin: 1 msat is 10 of them.
  const prefix = `ln${NETWORKS[network]}${amountMsats === null ? '' : `${amountMsats * BigInt(10)}p`}`

  const tag = (name: keyof typeof TAGS, data: number[]) => [
    TAGS[name],
    ...intWords(data.length, 2),
    ...data
  ]
  const hexWords = (hex: string) => bech32.toWords(Buffer.from(hex, 'hex'))
  const words = [
    ...intWords(Math.floor(Date.now() / 1000) - ageSeconds, 7),
    ...tag('payment_hash', hexWords(paymentHash)),
    ...tag('payment_secret', bech32.toWords(crypto.randomBytes(32))),
    ...(descriptionHash
      ? tag('description_hash', hexWords(descriptionHash))
      : tag('description', bech32.toWords(Buffer.from(description, 'utf8')))),
    ...(expirySeconds === null ? [] : tag('expiry', intWords(expirySeconds))),
    ...[finalCltvBlocks ?? []]
      .flat()
      .flatMap(blocks => tag('min_final_cltv_expiry', intWords(blocks)))
  ]

  // Signed over the prefix and the data zero-padded to a whole byte; the
  // invoice carries r, s and then the recovery id.
  const signature = secp256k1.sign(
    Uint8Array.from([
      ...Buffer.from(prefix, 'utf8'),
      ...utils.convertRadix2(words, 5, 8, true)
    ]),
    crypto.randomBytes(32),
    { format: 'recovered' }
  )
  return {
    bolt11: bech32.encode(
      prefix,
      [
        ...words,
        ...bech32.toWords(
          Uint8Array.from([...signature.subarray(1), signature[0]])
        )
      ],
      false
    ) as string,
    paymentHash,
    preimage: preimage.toString('hex')
  }
}
