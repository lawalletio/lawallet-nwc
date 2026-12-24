import { describe, expect, it } from 'vitest'
import { defineKeyset, escapeLike } from '@/lib/validation/keyset'
import { ValidationError } from '@/types/server/errors'

const keyset = defineKeyset('things', [
  { field: 'pinned', dir: 'desc', type: 'boolean' },
  { field: 'createdAt', dir: 'desc', type: 'date' },
  { field: 'name', dir: 'asc', type: 'string' }
])

const at = new Date('2026-01-02T03:04:05.678Z')
const row = (pinned: boolean, name: string) => ({
  pinned,
  createdAt: at,
  name,
  extra: 1
})
const encode = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString('base64url')

describe('defineKeyset', () => {
  it('orders by every column and takes one row more than the page', () => {
    expect(keyset.page({ limit: 2 })).toEqual({
      orderBy: [{ pinned: 'desc' }, { createdAt: 'desc' }, { name: 'asc' }],
      take: 3,
      after: undefined
    })
    expect(keyset.page({}).take).toBeUndefined()
  })

  it('names the next page by the last kept row, or null at the end', () => {
    const rows = [row(true, 'a'), row(true, 'b'), row(false, 'c')]
    const { items, nextCursor } = keyset.cut(rows, 2)
    expect(items).toEqual(rows.slice(0, 2))
    expect(nextCursor).toBe(encode(['things', true, at.toISOString(), 'b']))
    expect(keyset.cut(rows, 3).nextCursor).toBeNull()
    expect(keyset.cut([], 3)).toEqual({ items: [], nextCursor: null })
  })

  it('turns a cursor into the rows that sort after it, with no re-read', () => {
    const { nextCursor } = keyset.cut([row(true, 'b'), row(false, 'c')], 1)
    const { after } = keyset.page({ limit: 1, cursor: nextCursor! })
    expect(after).toEqual({
      OR: [
        // pinned desc: after `true` come the rows that are not pinned
        { AND: [{ pinned: false }] },
        { AND: [{ pinned: true }, { createdAt: { lt: at } }] },
        { AND: [{ pinned: true }, { createdAt: at }, { name: { gt: 'b' } }] }
      ]
    })
  })

  it('has nothing beyond the last value of a boolean column', () => {
    const cursor = encode(['things', false, at.toISOString(), 'c'])
    const { after } = keyset.page<{ OR: unknown[] }>({ limit: 1, cursor })
    // pinned desc: nothing sorts after `false` on that column alone
    expect(after!.OR).toHaveLength(2)
    expect(after!.OR[0]).toEqual({
      AND: [{ pinned: false }, { createdAt: { lt: at } }]
    })
  })

  it.each([
    ['not base64 JSON', 'u2'],
    ['another list', encode(['others', true, at.toISOString(), 'b'])],
    ['too few values', encode(['things', true, at.toISOString()])],
    ['too many values', encode(['things', true, at.toISOString(), 'b', 1])],
    ['not an array', encode({ list: 'things' })],
    ['a wrong type', encode(['things', 'true', at.toISOString(), 'b'])],
    ['an impossible date', encode(['things', true, 'yesterday', 'b'])],
    ['a number for a string', encode(['things', true, at.toISOString(), 7])],
    ['a NUL byte', encode(['things', true, at.toISOString(), 'b\0'])]
  ])('refuses a cursor that is %s', (_, cursor) => {
    expect(() => keyset.page({ limit: 2, cursor })).toThrow(ValidationError)
  })

  it('refuses a cursor without a limit', () => {
    const cursor = encode(['things', true, at.toISOString(), 'b'])
    expect(() => keyset.page({ cursor })).toThrow('cursor requires limit')
  })
})

describe('escapeLike', () => {
  it('escapes the LIKE wildcards and the escape character itself', () => {
    expect(escapeLike('bob_1')).toBe('bob\\_1')
    expect(escapeLike('100%')).toBe('100\\%')
    expect(escapeLike('a\\b')).toBe('a\\\\b')
    expect(escapeLike('plain')).toBe('plain')
  })
})
