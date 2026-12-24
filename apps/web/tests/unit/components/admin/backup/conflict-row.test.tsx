import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ConflictRow } from '@/components/admin/backup/conflict-row'
import type { BackupConflict } from '@/lib/client/backup-types'

const conflict = (overrides: Partial<BackupConflict> = {}): BackupConflict => ({
  id: 'users:u1',
  table: 'users',
  kind: 'secondary-unique',
  rowKey: 'u1',
  message: 'User alice already exists with a different id.',
  suggestedStrategy: 'skip',
  allowedStrategies: ['skip', 'overwrite', 'rename'],
  ...overrides
})

describe('ConflictRow', () => {
  it('explains the conflict and offers only the resolutions it allows', () => {
    render(
      <ConflictRow
        conflict={conflict({ allowedStrategies: ['skip', 'rename'] })}
        value="skip"
        onChange={vi.fn()}
      />
    )

    expect(
      screen.getByText('User alice already exists with a different id.')
    ).toBeInTheDocument()
    expect(screen.getAllByRole('radio')).toHaveLength(2)
    expect(screen.getByRole('radio', { name: /^Skip/ })).toBeChecked()
    expect(
      screen.getByRole('radio', { name: /^Import as a copy/ })
    ).not.toBeChecked()
    expect(screen.queryByRole('radio', { name: /^Overwrite/ })).toBeNull()
  })

  it('marks the suggested resolution as recommended, and no other', () => {
    render(
      <ConflictRow
        conflict={conflict({ suggestedStrategy: 'overwrite' })}
        value="skip"
        onChange={vi.fn()}
      />
    )

    expect(
      screen.getByRole('radio', { name: /^Overwrite\s*Recommended/ })
    ).toBeInTheDocument()
    expect(screen.getAllByText('Recommended')).toHaveLength(1)
  })

  it('reports the resolution the admin picks', async () => {
    const onChange = vi.fn()
    render(
      <ConflictRow conflict={conflict()} value="skip" onChange={onChange} />
    )

    await userEvent.click(screen.getByRole('radio', { name: /^Overwrite/ }))

    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith('overwrite')
  })

  it('says what each resolution does to the existing record', () => {
    render(
      <ConflictRow conflict={conflict()} value="skip" onChange={vi.fn()} />
    )

    expect(
      screen.getByText('Keep what’s here, ignore the backup version.')
    ).toBeInTheDocument()
    expect(
      screen.getByText('Replace the existing record with the backup version.')
    ).toBeInTheDocument()
    expect(
      screen.getByText('Keep both — import under a new name.')
    ).toBeInTheDocument()
  })

  it.each([
    ['isPrimary', 'non-primary'],
    ['isDefault', 'non-default']
  ])(
    'tells the admin that skipping a %s clash still imports the row, demoted',
    (field, demoted) => {
      render(
        <ConflictRow
          conflict={conflict({
            kind: 'partial-unique',
            field,
            importsEvenOnSkip: true,
            allowedStrategies: ['skip', 'overwrite']
          })}
          value="skip"
          onChange={vi.fn()}
        />
      )

      expect(
        screen.getByText(
          `Import the backup row as a ${demoted} copy; keep the existing one.`
        )
      ).toBeInTheDocument()
      expect(
        screen.queryByText('Keep what’s here, ignore the backup version.')
      ).toBeNull()
    }
  )
})
