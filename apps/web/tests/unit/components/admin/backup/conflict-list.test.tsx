import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ConflictList } from '@/components/admin/backup/conflict-list'
import type {
  BackupConflict,
  BackupResolutionStrategy
} from '@/lib/client/backup-types'

const conflict = (
  id: string,
  table: BackupConflict['table'],
  message: string,
  suggestedStrategy: BackupResolutionStrategy = 'skip'
): BackupConflict => ({
  id,
  table,
  kind: 'pk',
  rowKey: id,
  message,
  suggestedStrategy,
  allowedStrategies: ['skip', 'overwrite']
})

const CONFLICTS = [
  conflict('users:u1', 'users', 'User alice differs.'),
  conflict('users:u2', 'users', 'User bob differs.', 'overwrite'),
  conflict('cards:c1', 'cards', 'Card c1 differs.')
]

function mount(props: Partial<React.ComponentProps<typeof ConflictList>> = {}) {
  const handlers = {
    onResolutionChange: vi.fn(),
    onDefaultStrategyChange: vi.fn(),
    onApplyDefaultToAll: vi.fn()
  }
  render(
    <ConflictList
      conflicts={CONFLICTS}
      resolutions={{}}
      defaultStrategy="skip"
      {...handlers}
      {...props}
    />
  )
  return handlers
}

describe('ConflictList', () => {
  it('says the backup restores cleanly when there is nothing to resolve', () => {
    mount({ conflicts: [] })

    expect(
      screen.getByText(
        'No conflicts — everything in this backup can be restored cleanly.'
      )
    ).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Apply to all' })).toBeNull()
  })

  it('groups the conflicts by table with how many each has', () => {
    mount()

    expect(
      screen.getByRole('button', { name: 'Users 2 conflicts' })
    ).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'Cards 1 conflicts' })
    ).toBeInTheDocument()
  })

  it('opens the first table and reveals another when its header is pressed', async () => {
    mount()

    expect(screen.getByText('User alice differs.')).toBeInTheDocument()
    expect(screen.queryByText('Card c1 differs.')).toBeNull()

    await userEvent.click(
      screen.getByRole('button', { name: 'Cards 1 conflicts' })
    )

    expect(screen.getByText('Card c1 differs.')).toBeInTheDocument()
  })

  it('preselects the suggested resolution until the admin has chosen one', () => {
    mount({ resolutions: { 'users:u1': 'overwrite' } })

    const [alice, bob] = screen.getAllByRole('radio', { name: /^Overwrite/ })
    const [aliceSkip, bobSkip] = screen.getAllByRole('radio', { name: /^Skip/ })
    // alice: the admin's choice; bob: the suggestion.
    expect(alice).toBeChecked()
    expect(aliceSkip).not.toBeChecked()
    expect(bob).toBeChecked()
    expect(bobSkip).not.toBeChecked()
  })

  it('reports which conflict was resolved and how', async () => {
    const { onResolutionChange } = mount()

    // The second conflict, against its suggestion.
    await userEvent.click(screen.getAllByRole('radio', { name: /^Skip/ })[1])

    expect(onResolutionChange).toHaveBeenCalledExactlyOnceWith(
      'users:u2',
      'skip'
    )
  })

  it('shows the current default strategy and asks to apply it to every conflict', async () => {
    const { onApplyDefaultToAll, onResolutionChange } = mount({
      defaultStrategy: 'overwrite'
    })

    expect(screen.getByRole('combobox')).toHaveTextContent('Overwrite')

    await userEvent.click(screen.getByRole('button', { name: 'Apply to all' }))

    expect(onApplyDefaultToAll).toHaveBeenCalledTimes(1)
    expect(onResolutionChange).not.toHaveBeenCalled()
  })

  it('reports the default strategy the admin picks', async () => {
    const user = userEvent.setup()
    const { onDefaultStrategyChange } = mount()

    await user.click(screen.getByRole('combobox'))
    await user.click(await screen.findByRole('option', { name: 'Overwrite' }))

    expect(onDefaultStrategyChange).toHaveBeenCalledWith('overwrite')
  })
})
