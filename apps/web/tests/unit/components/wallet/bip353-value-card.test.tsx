import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ComponentProps } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))

vi.mock('sonner', () => ({ toast }))

import { Bip353ValueCard } from '@/components/wallet/bip353-value-card'

const SP = 'sp1qqweplq6ylpfrzuq6hfznzmv28djsraupudz0s0dclyt8erh70pgwxqkz2k5'
const HANDLE = '₿alice@example.com'

const onSave = vi.fn()

function renderCard(
  over: Partial<ComponentProps<typeof Bip353ValueCard>> = {}
) {
  return render(
    <Bip353ValueCard
      id="sp"
      username="alice"
      domain="example.com"
      current={null}
      enabled
      isOwner
      intro="Payers reach your silent payment address at"
      inputLabel="Silent payment address"
      placeholder="sp1…"
      unavailable="Silent payments are not enabled on this community."
      saving={false}
      onSave={onSave}
      savedMessage="Silent payment address published"
      removedMessage="Silent payment address removed"
      {...over}
    />
  )
}

const input = () => screen.getByLabelText('Silent payment address')

beforeEach(() => {
  vi.clearAllMocks()
  onSave.mockResolvedValue(undefined)
})

describe('Bip353ValueCard availability', () => {
  it('explains that the instruction is unavailable when the operator has it off', () => {
    renderCard({ enabled: false })

    expect(
      screen.getByText('Silent payments are not enabled on this community.')
    ).toBeInTheDocument()
    expect(screen.queryByRole('textbox')).toBeNull()
  })

  it('keeps showing a published value read-only after the operator turns it off', () => {
    renderCard({ enabled: false, current: SP })

    expect(screen.getByText(SP)).toBeInTheDocument()
    expect(screen.queryByRole('textbox')).toBeNull()
  })

  it('lets the owner remove a value after the operator turns it off', async () => {
    const user = userEvent.setup()
    renderCard({ enabled: false, current: SP })

    await user.click(screen.getByRole('button', { name: 'Remove' }))

    expect(onSave).toHaveBeenCalledExactlyOnceWith(null)
  })

  it('shows the published value read-only to someone who is not the owner', () => {
    renderCard({ isOwner: false, current: SP })

    expect(screen.getByText(SP)).toBeInTheDocument()
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Update' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull()
  })

  it('names the BIP-353 handle payers type, or the one it is given', () => {
    const view = renderCard()
    expect(screen.getByText(HANDLE)).toBeInTheDocument()

    view.unmount()
    renderCard({ handle: 'alice@example.com' })
    expect(screen.getByText('alice@example.com')).toBeInTheDocument()
    expect(screen.queryByText(HANDLE)).toBeNull()
  })
})

describe('Bip353ValueCard publishing', () => {
  it('publishes the trimmed value and confirms it', async () => {
    const user = userEvent.setup()
    renderCard()
    const publish = screen.getByRole('button', { name: 'Publish' })
    expect(publish).toBeDisabled()

    await user.type(input(), `  ${SP}  `)
    await user.click(publish)

    expect(onSave).toHaveBeenCalledExactlyOnceWith(SP)
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledExactlyOnceWith(
        'Silent payment address published'
      )
    )
  })

  it('does not publish a blank value', async () => {
    const user = userEvent.setup()
    renderCard()

    await user.type(input(), '   {Enter}')

    expect(screen.getByRole('button', { name: 'Publish' })).toBeDisabled()
    expect(onSave).not.toHaveBeenCalled()
  })

  it('does not save a value that was not changed', async () => {
    const user = userEvent.setup()
    renderCard({ current: SP })

    await user.type(input(), '{Enter}')

    expect(screen.getByRole('button', { name: 'Update' })).toBeDisabled()
    expect(onSave).not.toHaveBeenCalled()
  })

  it('updates a published value', async () => {
    const user = userEvent.setup()
    renderCard({ current: SP })

    await user.clear(input())
    await user.type(input(), 'sp1qnew{Enter}')

    expect(onSave).toHaveBeenCalledExactlyOnceWith('sp1qnew')
  })

  it('removes a published value and confirms the removal', async () => {
    const user = userEvent.setup()
    renderCard({ current: SP })

    await user.click(screen.getByRole('button', { name: 'Remove' }))

    expect(onSave).toHaveBeenCalledExactlyOnceWith(null)
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledExactlyOnceWith(
        'Silent payment address removed'
      )
    )
  })

  it('offers no Remove before anything is published', () => {
    renderCard()

    expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull()
  })

  it('shows why the save was refused and confirms nothing', async () => {
    onSave.mockRejectedValue(new Error('DNS provider refused the record'))
    const user = userEvent.setup()
    renderCard()

    await user.type(input(), `${SP}{Enter}`)

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledExactlyOnceWith(
        'DNS provider refused the record'
      )
    )
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('falls back to a generic failure message', async () => {
    onSave.mockRejectedValue('nope')
    const user = userEvent.setup()
    renderCard({ current: SP })

    await user.click(screen.getByRole('button', { name: 'Remove' }))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledExactlyOnceWith('Failed to save')
    )
  })

  it('locks the form while a save is in flight', async () => {
    const user = userEvent.setup()
    renderCard({ current: SP, saving: true })

    expect(input()).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Update' })).toBeDisabled()
    const remove = screen.getByRole('button', { name: 'Remove' })
    expect(remove).toBeDisabled()
    await user.click(remove)

    expect(onSave).not.toHaveBeenCalled()
  })
})

describe('Bip353ValueCard copy', () => {
  it('copies the handle of a published value', async () => {
    const user = userEvent.setup()
    const writeText = vi
      .spyOn(navigator.clipboard, 'writeText')
      .mockResolvedValue()
    renderCard({ current: SP })

    await user.click(screen.getByRole('button', { name: 'Copy address' }))

    expect(writeText).toHaveBeenCalledExactlyOnceWith(HANDLE)
    expect(toast.success).toHaveBeenCalledExactlyOnceWith('Copied')
  })

  it('offers nothing to copy before a value is published', () => {
    renderCard()

    expect(screen.queryByRole('button', { name: 'Copy address' })).toBeNull()
  })
})
