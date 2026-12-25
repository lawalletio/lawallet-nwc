import { beforeEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { resetPrismaMock } from '@/tests/helpers/prisma-mock'
import { pluginStore } from '@/tests/helpers/plugin-store'
import {
  deleteRecord,
  getRecord,
  listRecords,
  putRecord
} from '@/plugins/_runtime/records'

// Complements tests/unit/lib/plugins-runtime.test.ts (validation on write,
// corrupt rows on read): what a plugin gets back from its own storage, and
// that the namespace of one plugin is closed to every other.

const schema = z.object({ label: z.string() })

let store: ReturnType<typeof pluginStore>

beforeEach(() => {
  resetPrismaMock()
  store = pluginStore()
})

describe('a plugin’s own records', () => {
  it('reads back what it stored', async () => {
    await putRecord('alpha', 'item', 'a', schema, { label: 'first' })

    expect(await getRecord('alpha', 'item', 'a', schema)).toEqual({
      label: 'first'
    })
  })

  it('reads null for a record it never stored', async () => {
    expect(await getRecord('alpha', 'item', 'missing', schema)).toBeNull()
  })

  it('replaces the data when it stores the same key again', async () => {
    await putRecord('alpha', 'item', 'a', schema, { label: 'first' })
    await putRecord('alpha', 'item', 'a', schema, { label: 'second' })

    expect(await getRecord('alpha', 'item', 'a', schema)).toEqual({
      label: 'second'
    })
    expect(store.records({ pluginId: 'alpha' })).toHaveLength(1)
  })

  it('stores what the schema produced, not the raw input', async () => {
    const trimmed = z.object({ label: z.string().trim() })

    await putRecord('alpha', 'item', 'a', trimmed, { label: '  padded  ' })

    expect(store.records({ pluginId: 'alpha' })[0].data).toEqual({
      label: 'padded'
    })
  })

  it('lists one kind, newest first, with each record’s key', async () => {
    await putRecord('alpha', 'item', 'a', schema, { label: 'first' })
    await putRecord('alpha', 'item', 'b', schema, { label: 'second' })
    await putRecord('alpha', 'config', 'main', schema, { label: 'config' })

    expect(await listRecords('alpha', 'item', schema)).toEqual([
      { key: 'b', data: { label: 'second' } },
      { key: 'a', data: { label: 'first' } }
    ])
  })

  it('lists nothing for a kind it never stored', async () => {
    expect(await listRecords('alpha', 'item', schema)).toEqual([])
  })

  it('deletes one record and keeps its other keys', async () => {
    await putRecord('alpha', 'item', 'a', schema, { label: 'first' })
    await putRecord('alpha', 'item', 'b', schema, { label: 'second' })

    await deleteRecord('alpha', 'item', 'a')

    expect(await getRecord('alpha', 'item', 'a', schema)).toBeNull()
    expect(await getRecord('alpha', 'item', 'b', schema)).toEqual({
      label: 'second'
    })
  })

  it('deletes a record that is not there without failing', async () => {
    await expect(deleteRecord('alpha', 'item', 'missing')).resolves.toBe(
      undefined
    )
  })
})

describe('records of two plugins under the same kind and key', () => {
  beforeEach(async () => {
    await putRecord('alpha', 'item', 'shared', schema, { label: 'alpha data' })
    await putRecord('beta', 'item', 'shared', schema, { label: 'beta data' })
  })

  it('gives each plugin its own record', async () => {
    expect(await getRecord('alpha', 'item', 'shared', schema)).toEqual({
      label: 'alpha data'
    })
    expect(await getRecord('beta', 'item', 'shared', schema)).toEqual({
      label: 'beta data'
    })
  })

  it('never lists another plugin’s records', async () => {
    expect(await listRecords('alpha', 'item', schema)).toEqual([
      { key: 'shared', data: { label: 'alpha data' } }
    ])
  })

  it('does not overwrite another plugin’s record on a write', async () => {
    await putRecord('alpha', 'item', 'shared', schema, { label: 'changed' })

    expect(await getRecord('beta', 'item', 'shared', schema)).toEqual({
      label: 'beta data'
    })
  })

  it('does not delete another plugin’s record', async () => {
    await deleteRecord('alpha', 'item', 'shared')

    expect(await getRecord('alpha', 'item', 'shared', schema)).toBeNull()
    expect(await getRecord('beta', 'item', 'shared', schema)).toEqual({
      label: 'beta data'
    })
  })

  it('reads null for a key only the other plugin stored', async () => {
    await putRecord('beta', 'item', 'beta-only', schema, { label: 'private' })

    expect(await getRecord('alpha', 'item', 'beta-only', schema)).toBeNull()
  })
})
