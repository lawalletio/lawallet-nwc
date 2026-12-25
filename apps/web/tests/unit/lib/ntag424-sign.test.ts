import { describe, it, expect } from 'vitest'
import { randomBytes } from 'crypto'
import {
  cardToNtag424WipeData,
  cardToNtag424WriteData,
  generateNtag424Values,
  signNtag424Tap,
  verifyNtag424FromPC
} from '@/lib/ntag424'
import type { Ntag424 } from '@/types/ntag424'

// `signNtag424Tap` is the server-side inverse of `verifyNtag424FromPC` (used by
// the card emulator so keys never leave the server). These tests prove the two
// agree by signing a tap and validating it with the real verifier.

function fakeNtag(overrides: Partial<Ntag424> = {}): Ntag424 {
  return {
    cid: randomBytes(7).toString('hex'), // 7-byte NTAG424 UID
    k0: randomBytes(16).toString('hex'),
    k1: randomBytes(16).toString('hex'),
    k2: randomBytes(16).toString('hex'),
    k3: randomBytes(16).toString('hex'),
    k4: randomBytes(16).toString('hex'),
    ctr: 0,
    ...overrides
  } as Ntag424
}

describe('signNtag424Tap ↔ verifyNtag424FromPC', () => {
  it('produces a p/c the server accepts and decodes to the right counter', async () => {
    const ntag = fakeNtag()
    const { p, c } = await signNtag424Tap(ntag, 1)

    expect(p).toMatch(/^[A-F0-9]{32}$/)
    expect(c).toMatch(/^[A-F0-9]{16}$/)

    const res = await verifyNtag424FromPC(ntag, p, c)
    expect('ok' in res).toBe(true)
    if ('ok' in res) {
      expect(res.ctrNew).toBe(1)
    }
  })

  it('round-trips across several counter values', async () => {
    const ntag = fakeNtag()
    for (const ctr of [1, 42, 100, 65535, 16777215]) {
      const { p, c } = await signNtag424Tap(ntag, ctr)
      const res = await verifyNtag424FromPC(ntag, p, c)
      expect('ok' in res, `ctr ${ctr}`).toBe(true)
      if ('ok' in res) expect(res.ctrNew).toBe(ctr)
    }
  })

  it('only requires cid/k1/k2 to sign', async () => {
    const ntag = fakeNtag()
    const { p, c } = await signNtag424Tap(
      { cid: ntag.cid, k1: ntag.k1, k2: ntag.k2 },
      1
    )
    const res = await verifyNtag424FromPC(ntag, p, c)
    expect('ok' in res).toBe(true)
  })
})

describe('verifyNtag424FromPC with a URL that no card wrote', () => {
  it.each([
    ['no p', undefined, 'A'.repeat(16)],
    ['a short p', 'A'.repeat(31), 'A'.repeat(16)],
    ['a lower-case p', 'a'.repeat(32), 'A'.repeat(16)],
    ['no c', 'A'.repeat(32), undefined],
    ['a long c', 'A'.repeat(32), 'A'.repeat(17)],
    ['a p of another key', 'A'.repeat(32), 'A'.repeat(16)]
  ])('refuses %s', async (_, p, c) => {
    expect(await verifyNtag424FromPC(fakeNtag(), p, c)).toEqual({
      error: expect.anything()
    })
  })
})

describe('what a phone writes to the card', () => {
  const card = () => fakeNtag()

  it('carries the keys of the chip and the scan URL of the card', () => {
    const ntag = card()
    const { k0, k1, k2, k3, k4 } = ntag

    expect(
      cardToNtag424WriteData(ntag, 'card-1', 'Ana', 'wallet.example')
    ).toMatchObject({
      card_name: 'Ana',
      id: ntag.cid,
      k0,
      k1,
      k2,
      k3,
      k4,
      lnurlw_base: expect.stringMatching(
        /^lnurlw:\/\/wallet\.example\/.*card-1/
      )
    })
  })

  it('names a card without a title', () => {
    expect(
      cardToNtag424WriteData(card(), 'card-1', null, 'wallet.example').card_name
    ).toBe('Unnamed')
  })

  it('wipes with the same keys', () => {
    const ntag = card()
    const { cid, k0, k1, k2, k3, k4 } = ntag

    expect(cardToNtag424WipeData(ntag)).toMatchObject({
      action: 'wipe',
      uid: cid,
      k0,
      k1,
      k2,
      k3,
      k4
    })
  })

  it('gives every card five different keys and a counter at zero', () => {
    const a = generateNtag424Values('04aabbccddeeff')
    const b = generateNtag424Values('04aabbccddeeff')
    const keys = [a, b].flatMap(v => [v.k0, v.k1, v.k2, v.k3, v.k4])

    expect(new Set(keys).size).toBe(10)
    expect(keys.every(key => /^[0-9a-f]{32}$/.test(key))).toBe(true)
    expect(a).toMatchObject({ cid: '04aabbccddeeff', ctr: 0 })
  })
})
