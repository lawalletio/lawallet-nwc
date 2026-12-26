import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { CASCADE_CHILDREN, TABLE_DESCRIPTORS } from '@/lib/backup/tables'

// What this protects: replace mode refuses to empty a table whose rows take
// rows of other tables with them, and it knows those tables from a list. A
// cascading relation added to the schema and not to the list would be deleted
// by a replace restore without a word.

const delegate = (model: string) => model[0].toLowerCase() + model.slice(1)

/** parent model → child models, for every `onDelete: Cascade` in the schema. */
function cascadesInSchema(): Record<string, string[]> {
  const schema = readFileSync(
    join(process.cwd(), 'prisma/schema.prisma'),
    'utf8'
  )
  const out: Record<string, string[]> = {}
  for (const [, child, body] of schema.matchAll(
    /^model (\w+) \{\n([\s\S]*?)^\}/gm
  )) {
    for (const [, parent] of body.matchAll(
      /^\s+\w+\s+(\w+)\??\s+@relation\([^\n]*onDelete: Cascade/gm
    )) {
      if (parent !== child) (out[delegate(parent)] ??= []).push(delegate(child))
    }
  }
  return out
}

describe('CASCADE_CHILDREN', () => {
  it('lists every model the schema deletes together with a row of a backup table', () => {
    const schema = cascadesInSchema()
    // Guards the parser itself: an empty read would make the comparison pass.
    expect(schema.invoice).toEqual(['proxyPayment'])

    const expected: Record<string, string[]> = {}
    for (const desc of Object.values(TABLE_DESCRIPTORS)) {
      const children = [...new Set(schema[desc.model] ?? [])].sort()
      if (children.length > 0) expected[desc.name] = children
    }
    const listed = Object.fromEntries(
      Object.entries(CASCADE_CHILDREN).map(([table, models]) => [
        table,
        [...models].sort()
      ])
    )

    expect(listed).toEqual(expected)
  })
})
