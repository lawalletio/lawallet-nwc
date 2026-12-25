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
    // pinned desc: every row is at or after `true`, so nothing bounds a scan
    expect(after).toEqual({
      OR: [
        // after `true` come the rows that are not pinned
        { AND: [{ pinned: false }] },
        { AND: [{ pinned: true }, { createdAt: { lt: at } }] },
        { AND: [{ pinned: true }, { createdAt: at }, { name: { gt: 'b' } }] }
      ]
    })
  })

  it('bounds the scan by the first column, so a deep page is not read from the top', () => {
    const byDate = defineKeyset('dated', [
      { field: 'createdAt', dir: 'desc', type: 'date' },
      { field: 'id', dir: 'asc', type: 'string' }
    ])
    const cursor = encode(['dated', at.toISOString(), 'k'])
    expect(byDate.page({ limit: 1, cursor }).after).toEqual({
      AND: [
        { createdAt: { lte: at } },
        {
          OR: [
            { AND: [{ createdAt: { lt: at } }] },
            { AND: [{ createdAt: at }, { id: { gt: 'k' } }] }
          ]
        }
      ]
    })

    const ascending = defineKeyset('named', [
      { field: 'name', dir: 'asc', type: 'string' }
    ])
    expect(
      ascending.page({ limit: 1, cursor: encode(['named', 'k']) }).after
    ).toEqual({
      AND: [{ name: { gte: 'k' } }, { OR: [{ AND: [{ name: { gt: 'k' } }] }] }]
    })
  })

  it('has nothing beyond the last value of a boolean column', () => {
    const cursor = encode(['things', false, at.toISOString(), 'c'])
    const { after } = keyset.page<{
      AND: [unknown, { OR: unknown[] }]
    }>({ limit: 1, cursor })
    // pinned desc: nothing sorts after `false` on that column alone, and
    // only the unpinned rows are at or after it
    const [bound, { OR }] = after!.AND
    expect(bound).toEqual({ pinned: false })
    expect(OR).toHaveLength(2)
    expect(OR[0]).toEqual({
      AND: [{ pinned: false }, { createdAt: { lt: at } }]
    })
  })

  it.each([
    ['null', { pinned: true, createdAt: null, name: 'a' }],
    ['not selected', { pinned: true, name: 'a' }]
  ])('refuses to page rows whose sort value is %s', (_, bad) => {
    // Even with no next page: the misuse shows on the first request.
    expect(() => keyset.cut([row(true, 'a'), bad], 5)).toThrow(
      'keyset "things": a row has no "createdAt"'
    )
  })

  it.each([
    ['not base64 JSON', 'u2'],
    ['another list', encode(['others', true, at.toISOString(), 'b'])],
    ['too few values', encode(['things', true, at.toISOString()])],
    ['too many values', encode(['things', true, at.toISOString(), 'b', 1])],
    ['not an array', encode({ list: 'things' })],
    ['a wrong type', encode(['things', 'true', at.toISOString(), 'b'])],
    ['an impossible date', encode(['things', true, 'yesterday', 'b'])],
    ['a date not written by cut', encode(['things', true, '2026', 'b'])],
    [
      'a date in year zero',
      encode(['things', true, '0000-01-01T00:00:00.000Z', 'b'])
    ],
    [
      'a date before year zero',
      encode(['things', true, '-000001-01-01T00:00:00.000Z', 'b'])
    ],
    [
      'the earliest date JavaScript holds',
      encode(['things', true, '-271821-04-20T00:00:00.000Z', 'b'])
    ],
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
