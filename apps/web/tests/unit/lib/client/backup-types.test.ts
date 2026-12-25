import { describe, expect, it } from 'vitest'
import {
  BACKUP_CATEGORIES,
  BACKUP_PASSWORD_INVALID,
  BACKUP_PASSWORD_REQUIRED,
  TABLE_LABELS,
  tableLabel
} from '@/lib/client/backup-types'
import {
  backupCategoryEnum,
  backupTableName,
  type BackupTableName
} from '@/lib/validation/schemas'
import * as archive from '@/lib/backup/archive'

describe('backup categories', () => {
  it('offers every category the export API accepts, once each', () => {
    expect(BACKUP_CATEGORIES.map(c => c.key).sort()).toEqual(
      [...backupCategoryEnum.options].sort()
    )
  })

  it('preselects what a restore needs and leaves the large or re-fetchable data off', () => {
    const preselected = BACKUP_CATEGORIES.filter(c => c.defaultOn).map(
      c => c.key
    )
    expect(preselected).toEqual(['core', 'settings', 'plugins'])
  })
})

describe('tableLabel', () => {
  it('has a human label for every table a backup can contain', () => {
    for (const table of backupTableName.options) {
      expect(TABLE_LABELS[table], table).toBeTruthy()
      expect(tableLabel(table)).toBe(TABLE_LABELS[table])
    }
  })

  it('shows the raw table name for a table added by a newer backup format', () => {
    expect(tableLabel('futureTable' as BackupTableName)).toBe('futureTable')
  })
})

describe('backup password error codes', () => {
  it('match the codes the server sends, so the wizard still asks for the password', () => {
    expect(BACKUP_PASSWORD_REQUIRED).toBe(archive.BACKUP_PASSWORD_REQUIRED)
    expect(BACKUP_PASSWORD_INVALID).toBe(archive.BACKUP_PASSWORD_INVALID)
    expect(BACKUP_PASSWORD_REQUIRED).not.toBe(BACKUP_PASSWORD_INVALID)
  })
})
