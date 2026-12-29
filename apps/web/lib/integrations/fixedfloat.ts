import { createHmac } from 'node:crypto'
import type { ZodType } from 'zod'
import { rateLimit } from '@/lib/middleware/rate-limit'
import {
  fixedFloatCreateSchema,
  fixedFloatEmergencySchema,
  fixedFloatOrderSchema,
  fixedFloatPriceSchema
} from '@/lib/validation/schemas'
import { ServiceUnavailableError } from '@/types/server/errors'

/**
 * FixedFloat API v2 (https://ff.io/api). Every call is signed with the
 * account's secret, which cannot ship in an app, so this instance signs and
 * forwards what the app asks and hands back the answer. It keeps no order and
 * touches no funds. Bodies and answers carry addresses, amounts and order
 * tokens: never log them.
 */

const BASE = 'https://ff.io/api/v2'
const TIMEOUT_MS = 15_000

/** The methods the app may call, with the body each one takes. */
export const FIXEDFLOAT_METHODS = {
  price: fixedFloatPriceSchema,
  create: fixedFloatCreateSchema,
  order: fixedFloatOrderSchema,
  emergency: fixedFloatEmergencySchema
} satisfies Record<string, ZodType>

export type FixedFloatMethod = keyof typeof FIXEDFLOAT_METHODS

export const isFixedFloatMethod = (m: string): m is FixedFloatMethod =>
  Object.hasOwn(FIXEDFLOAT_METHODS, m)

/**
 * FixedFloat allows a key 250 weight units a minute (`create` weighs 50, the
 * rest 1) and blocks it for longer each time it goes over. The limiter counts
 * in fixed windows and FixedFloat may not, so this holds for any 60 seconds:
 * they touch at most 2 windows of a minute and 7 of ten seconds, which is
 * 2×2×50 + 7×6 = 242.
 *
 * ponytail: without Upstash each server process counts alone, so a deployment
 * that runs several (serverless) can go over; it needs UPSTASH_REDIS_* set.
 */
const BUDGET = {
  create: { bucket: 'fixedFloatCreate', maxRequests: 2, windowMs: 60_000 },
  other: { bucket: 'fixedFloatOther', maxRequests: 6, windowMs: 10_000 }
}

/**
 * Signs `body` and sends it to one FixedFloat method.
 *
 * @returns FixedFloat's answer (`{code,msg,data}`), as the text it sent.
 * @throws {TooManyRequestsError} When the instance's budget is used up.
 * @throws {ServiceUnavailableError} When FixedFloat gives no such answer.
 */
export async function callFixedFloat(
  request: Request,
  keys: Record<string, string>,
  method: FixedFloatMethod,
  body: unknown
): Promise<string> {
  await rateLimit(request, {
    ...BUDGET[method === 'create' ? 'create' : 'other'],
    identifier: 'instance',
    always: true
  })

  // Serialized once: the signature covers exactly the bytes that are sent.
  const payload = Buffer.from(JSON.stringify(body))
  let text: string
  let code: unknown
  try {
    const res = await fetch(`${BASE}/${method}`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json; charset=UTF-8',
        'X-API-KEY': keys.fixedfloat_api_key,
        'X-API-SIGN': createHmac('sha256', keys.fixedfloat_api_secret)
          .update(payload)
          .digest('hex')
      },
      body: payload,
      cache: 'no-store',
      // The key goes to FixedFloat and nowhere it may point to.
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS)
    })
    text = await res.text()
    code = JSON.parse(text)?.code
  } catch {
    // Its cause can quote the answer, so it is dropped and not logged.
    throw new ServiceUnavailableError('FixedFloat did not answer')
  }
  if (code == null) {
    throw new ServiceUnavailableError('FixedFloat did not answer')
  }
  return text
}

/** Admin "Test connection": prices a swap, which opens nothing. */
export async function testFixedFloat(
  request: Request,
  keys: Record<string, string>
): Promise<string> {
  const { code, msg } = JSON.parse(
    await callFixedFloat(request, keys, 'price', {
      type: 'fixed',
      fromCcy: 'BTC',
      toCcy: 'USDTTRC',
      direction: 'from',
      amount: 0.01
    })
  )
  if (Number(code) !== 0) throw new Error(`FixedFloat: ${msg || code}`)
  return 'Connected'
}
