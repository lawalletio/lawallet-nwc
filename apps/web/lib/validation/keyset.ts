import { ValidationError } from '@/types/server/errors'

type Direction = 'asc' | 'desc'
type KeyType = 'string' | 'date' | 'boolean'
type KeyValue = string | Date | boolean

interface KeyColumn {
  field: string
  dir: Direction
  type: KeyType
}

const invalidCursor = () => new ValidationError('Invalid cursor')

function decodeValue(type: KeyType, raw: unknown): KeyValue {
  if (type === 'boolean') {
    if (typeof raw === 'boolean') return raw
  } else if (typeof raw === 'string' && !raw.includes('\0')) {
    if (type === 'string') return raw
    // Only what `cut` writes: a full ISO timestamp, in the range a database
    // timestamp holds (year 0 and negative years parse here and fail there).
    const date = new Date(raw)
    if (
      !Number.isNaN(date.getTime()) &&
      date.toISOString() === raw &&
      raw >= '0001'
    ) {
      return date
    }
  }
  throw invalidCursor()
}

/** `column` strictly after `value` in `dir`, or null when nothing can be. */
function beyond({ field, dir, type }: KeyColumn, value: KeyValue) {
  // Prisma has no ordering filter for booleans: false sorts before true.
  if (type === 'boolean') {
    return value === (dir === 'desc') ? { [field]: !value } : null
  }
  return { [field]: { [dir === 'desc' ? 'lt' : 'gt']: value } }
}

/** `column` at or after `value` in `dir`, or null when every row is. */
function notBefore({ field, dir, type }: KeyColumn, value: KeyValue) {
  if (type === 'boolean') {
    return value === (dir === 'desc') ? null : { [field]: value }
  }
  return { [field]: { [dir === 'desc' ? 'lte' : 'gte']: value } }
}

/**
 * Keyset pagination for a list route.
 *
 * `columns` is the list's whole sort order and must end in a unique column.
 * The cursor is the last row's value for every one of them, so the next page
 * is "the rows that sort after these values" and does not depend on the
 * cursor row still existing, still matching the filter, or still sorting
 * where it did. (Prisma's own `cursor` re-reads that row and skips one: a
 * deleted cursor row ends the list early, and one that left the filter drops
 * a real row.) A row that itself moves across the cursor between two
 * requests can still be missed or repeated.
 *
 * `list` names the list inside the cursor, so one from another list is
 * refused instead of being read as a position in this one.
 *
 * The cursor is not signed and is not a security boundary: anyone can read
 * or write one. It only ever narrows the rows the route's own filter allows,
 * so that filter (an owner, a permission) must be in the same `AND`.
 */
export function defineKeyset(list: string, columns: readonly KeyColumn[]) {
  const orderBy = columns.map(({ field, dir }) => ({ [field]: dir }))

  function decode(cursor: string): KeyValue[] {
    let parsed: unknown
    try {
      parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
    } catch {
      throw invalidCursor()
    }
    if (
      !Array.isArray(parsed) ||
      parsed.length !== columns.length + 1 ||
      parsed[0] !== list
    ) {
      throw invalidCursor()
    }
    return columns.map((column, i) => decodeValue(column.type, parsed[i + 1]))
  }

  return {
    /**
     * What a `findMany` needs. Without `limit` it is the whole list in order;
     * with it, `limit + 1` rows after `cursor` (the extra row says whether
     * another page exists). `after` goes in an `AND` with the list's own
     * filter. A `cursor` without a `limit`, or one that does not decode for
     * this list, is a 400.
     */
    page<Where>({ limit, cursor }: { limit?: number; cursor?: string }) {
      if (cursor && !limit) {
        throw new ValidationError('cursor requires limit')
      }
      let after: Where | undefined
      if (cursor) {
        const values = decode(cursor)
        // A row-value comparison spelled out: for each column, "equal on
        // every column before it and beyond on this one".
        const OR = columns.flatMap((column, i) => {
          const step = beyond(column, values[i])
          if (!step) return []
          const equal = columns
            .slice(0, i)
            .map((earlier, j) => ({ [earlier.field]: values[j] }))
          return [{ AND: [...equal, step] }]
        })
        // The OR alone is a filter, not an index bound: without this a deep
        // page reads every row before it. The first column can bound a scan.
        const bound = notBefore(columns[0], values[0])
        after = (bound ? { AND: [bound, { OR }] } : { OR }) as Where
      }
      return { orderBy, take: limit ? limit + 1 : undefined, after }
    },

    /**
     * Cuts the look-ahead row off and names the cursor of the next page.
     * Throws when a row lacks a sort value: every column must be selected
     * and non-null.
     */
    cut<Row extends object>(rows: Row[], limit: number) {
      const items = rows.slice(0, limit)
      const last = items[items.length - 1] as Record<string, unknown>
      // A sort column that is null, or missing from the `select`, would make
      // a cursor this list then refuses: fail on the first page instead.
      const missing = last && columns.find(({ field }) => last[field] == null)
      if (missing) {
        throw new Error(`keyset "${list}": a row has no "${missing.field}"`)
      }
      const nextCursor =
        rows.length > limit
          ? Buffer.from(
              JSON.stringify([list, ...columns.map(({ field }) => last[field])])
            ).toString('base64url')
          : null
      return { items, nextCursor }
    }
  }
}

/** Escapes LIKE wildcards so a `contains` filter matches `q` literally. */
export function escapeLike(q: string): string {
  return q.replace(/[\\%_]/g, '\\$&')
}
