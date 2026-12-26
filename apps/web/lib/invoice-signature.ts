import { secp256k1 } from '@noble/curves/secp256k1.js'
import { bech32, utils } from '@scure/base'
import { decode } from 'light-bolt11-decoder'

/**
 * Recovers the node key that signed a BOLT 11 invoice, as compressed hex.
 *
 * `light-bolt11-decoder` checks the bech32 checksum and reads the fields, but
 * never looks at the signature. This does the rest of a full decode: it throws
 * when the invoice does not decode, when the signature is malformed, and when
 * the invoice names a payee (`n` field) other than the key that signed it.
 */
export function recoverInvoiceNodeKey(invoice: string): string {
  // The decoder emits a `payee` section that its type declarations leave out.
  const payee = decode(invoice).sections.find(
    s => (s.name as string) === 'payee'
  ) as { value: string } | undefined
  const { prefix, words } = bech32.decode(
    invoice.toLowerCase() as `${string}1${string}`,
    false
  )
  // The last 104 words are r (32 bytes), s (32) and the recovery id (1).
  const signature = bech32.fromWords(words.slice(-104))
  // A shorter data part would leave the recovery id undefined, which reads as 0.
  if (signature.length !== 65) throw new Error('Invoice signature is missing')
  // What was signed: the prefix, then the data before the signature with zero
  // bits appended up to a whole byte.
  const signed = Uint8Array.from([
    ...new TextEncoder().encode(prefix),
    ...utils.convertRadix2(words.slice(0, -104), 5, 8, true)
  ])
  const key = Buffer.from(
    secp256k1.recoverPublicKey(
      Uint8Array.from([signature[64], ...signature.subarray(0, 64)]),
      signed
    )
  ).toString('hex')
  if (payee && payee.value !== key) {
    throw new Error('Invoice signature does not match its payee')
  }
  return key
}
