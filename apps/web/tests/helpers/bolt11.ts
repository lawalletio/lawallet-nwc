import crypto from 'node:crypto'
import b11 from 'bolt11'

const NETWORKS = {
  bitcoin: undefined,
  testnet: {
    bech32: 'tb',
    pubKeyHash: 0x6f,
    scriptHash: 0xc4,
    validWitnessVersions: [0, 1]
  },
  regtest: {
    bech32: 'bcrt',
    pubKeyHash: 0x6f,
    scriptHash: 0xc4,
    validWitnessVersions: [0, 1]
  }
} as const

/**
 * A real, signed bolt11 invoice with its preimage. `ageSeconds` backdates the
 * timestamp so expiry can be exercised without faking the clock.
 */
export function signedInvoice({
  sats = 1000,
  msats,
  expirySeconds = 3600,
  ageSeconds = 0,
  finalCltvBlocks,
  network = 'bitcoin'
}: {
  sats?: number | null
  msats?: string
  expirySeconds?: number
  ageSeconds?: number
  /**
   * `min_final_cltv_expiry`, one tag per value. Left alone, the encoder writes
   * its own; `null` signs an invoice without the tag.
   */
  finalCltvBlocks?: number | number[] | null
  network?: keyof typeof NETWORKS
} = {}) {
  const preimage = crypto.randomBytes(32)
  const paymentHash = crypto.createHash('sha256').update(preimage).digest('hex')
  const amount =
    msats !== undefined
      ? { millisatoshis: msats }
      : sats === null
        ? {}
        : { satoshis: sats }
  const encoded = b11.encode(
    {
      ...amount,
      ...(NETWORKS[network] ? { network: NETWORKS[network] } : {}),
      timestamp: Math.floor(Date.now() / 1000) - ageSeconds,
      tags: [
        { tagName: 'payment_hash', data: paymentHash },
        {
          tagName: 'payment_secret',
          data: crypto.randomBytes(32).toString('hex')
        },
        { tagName: 'description', data: 'withdraw link test' },
        { tagName: 'expire_time', data: expirySeconds },
        ...[finalCltvBlocks ?? []].flat().map(data => ({
          tagName: 'min_final_cltv_expiry',
          data
        })),
        // Without its defaults the encoder wants this one spelled out.
        ...(finalCltvBlocks === null
          ? [
              {
                tagName: 'feature_bits',
                data: {
                  word_length: 4,
                  var_onion_optin: { required: false, supported: true },
                  payment_secret: { required: false, supported: true }
                }
              }
            ]
          : [])
      ]
    } as Parameters<typeof b11.encode>[0],
    finalCltvBlocks !== null
  )
  const { paymentRequest } = b11.sign(encoded, crypto.randomBytes(32))
  if (!paymentRequest) throw new Error('failed to sign test invoice')
  return {
    bolt11: paymentRequest,
    paymentHash,
    preimage: preimage.toString('hex')
  }
}
