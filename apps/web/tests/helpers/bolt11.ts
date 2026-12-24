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
  /** `min_final_cltv_expiry`; the tag is left out by default. */
  finalCltvBlocks?: number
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
  const encoded = b11.encode({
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
      ...(finalCltvBlocks === undefined
        ? []
        : [{ tagName: 'min_final_cltv_expiry', data: finalCltvBlocks }])
    ]
  } as Parameters<typeof b11.encode>[0])
  const { paymentRequest } = b11.sign(encoded, crypto.randomBytes(32))
  if (!paymentRequest) throw new Error('failed to sign test invoice')
  return {
    bolt11: paymentRequest,
    paymentHash,
    preimage: preimage.toString('hex')
  }
}
