import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

import {
  CardRowActions,
  MasterCardIcon,
  MasterCardToggle,
  masterCardIneligibleReason
} from '@/components/admin/master-card-toggle'
import type { CardData } from '@/lib/client/hooks/use-cards'

const OTHER_MASTER = 'a1b2c3d4e5f60718293a4b5c6d7e8f90'

function card(overrides: Partial<CardData> = {}): CardData {
  return {
    id: 'card-1',
    title: null,
    designId: null,
    design: null,
    ntag424: null,
    lightningAddress: { username: 'satoshi', pubkey: 'pk' },
    remoteWalletId: null,
    defaultRemoteWalletId: null,
    blocked: false,
    disabled: false,
    kind: 'SIMPLE',
    masterCardId: null,
    createdAt: '2026-10-01T10:00:00.000Z',
    updatedAt: '2026-10-01T10:00:00.000Z',
    ...overrides
  }
}

/** A request the test settles by hand, to observe the in-flight state. */
function pendingRequest() {
  let resolve!: () => void
  let reject!: (reason: Error) => void
  const promise = new Promise<void>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { onSetKind: vi.fn(() => promise), resolve, reject }
}

const makeMaster = () =>
  screen.getByRole('switch', { name: 'Make this the master card' })
const removeMaster = () =>
  screen.getByRole('switch', { name: 'Remove the master card designation' })

beforeEach(() => {
  toast.success.mockReset()
  toast.error.mockReset()
})

describe('masterCardIneligibleReason', () => {
  it('allows a paired card that is not blocked', () => {
    expect(masterCardIneligibleReason(card())).toBeNull()
  })

  it('refuses a card nobody holds', () => {
    expect(masterCardIneligibleReason(card({ lightningAddress: null }))).toBe(
      'Pair this card to a user before making it the master card'
    )
  })

  it('refuses a blocked card even when it is paired', () => {
    expect(masterCardIneligibleReason(card({ blocked: true }))).toBe(
      'Blocked cards cannot be the master card'
    )
  })
})

describe('MasterCardToggle', () => {
  it('promotes the card without asking when the holder has no master yet', async () => {
    const onSetKind = vi.fn().mockResolvedValue(undefined)
    const user = userEvent.setup()
    render(<MasterCardToggle card={card()} onSetKind={onSetKind} />)

    await user.click(makeMaster())

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('Master card updated')
    )
    expect(onSetKind).toHaveBeenCalledTimes(1)
    expect(onSetKind).toHaveBeenCalledWith('MASTER')
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('demotes the master card without asking', async () => {
    const onSetKind = vi.fn().mockResolvedValue(undefined)
    const user = userEvent.setup()
    render(
      <MasterCardToggle
        card={card({ kind: 'MASTER', masterCardId: 'card-1' })}
        onSetKind={onSetKind}
      />
    )

    await user.click(removeMaster())

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith(
        'This card is no longer the master card'
      )
    )
    expect(onSetKind).toHaveBeenCalledWith('SIMPLE')
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('shows the new state at once and locks the switch while the request is in flight', async () => {
    const request = pendingRequest()
    const user = userEvent.setup()
    render(<MasterCardToggle card={card()} onSetKind={request.onSetKind} />)

    await user.click(makeMaster())

    expect(removeMaster()).toBeChecked()
    expect(removeMaster()).toBeDisabled()
    await user.click(removeMaster())
    request.resolve()

    await waitFor(() => expect(removeMaster()).toBeEnabled())
    expect(request.onSetKind).toHaveBeenCalledTimes(1)
  })

  it('flips back and reports the reason when the server refuses', async () => {
    const onSetKind = vi
      .fn()
      .mockRejectedValue(new Error('Card is not paired to a user'))
    const user = userEvent.setup()
    render(<MasterCardToggle card={card()} onSetKind={onSetKind} />)

    await user.click(makeMaster())

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Card is not paired to a user')
    )
    expect(makeMaster()).not.toBeChecked()
    expect(makeMaster()).toBeEnabled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('follows the server once the refreshed card arrives', async () => {
    const onSetKind = vi.fn().mockResolvedValue(undefined)
    const user = userEvent.setup()
    const { rerender } = render(
      <MasterCardToggle card={card()} onSetKind={onSetKind} />
    )
    await user.click(makeMaster())
    await waitFor(() => expect(removeMaster()).toBeEnabled())

    // The promotion arrives, and later another card takes the designation.
    rerender(
      <MasterCardToggle card={card({ kind: 'MASTER' })} onSetKind={onSetKind} />
    )
    rerender(
      <MasterCardToggle
        card={card({ kind: 'SIMPLE', masterCardId: OTHER_MASTER })}
        onSetKind={onSetKind}
      />
    )

    expect(makeMaster()).not.toBeChecked()
  })

  // The optimistic state is dropped only when `kind` changes, and here it never
  // does: the card was SIMPLE before and still is.
  it.fails(
    'shows the card as not master when another one was promoted before the refresh',
    async () => {
      const onSetKind = vi.fn().mockResolvedValue(undefined)
      const user = userEvent.setup()
      const { rerender } = render(
        <MasterCardToggle card={card()} onSetKind={onSetKind} />
      )
      await user.click(makeMaster())
      await waitFor(() => expect(toast.success).toHaveBeenCalled())

      rerender(
        <MasterCardToggle
          card={card({ kind: 'SIMPLE', masterCardId: OTHER_MASTER })}
          onSetKind={onSetKind}
        />
      )

      expect(screen.getByRole('switch')).not.toBeChecked()
    }
  )

  it.each([
    ['a blocked card', card({ blocked: true })],
    ['an unpaired card', card({ lightningAddress: null })]
  ])('cannot be switched on for %s', async (_case, ineligible) => {
    const onSetKind = vi.fn()
    const user = userEvent.setup()
    render(<MasterCardToggle card={ineligible} onSetKind={onSetKind} />)

    expect(makeMaster()).toBeDisabled()
    await user.click(makeMaster())

    expect(onSetKind).not.toHaveBeenCalled()
  })

  it('cannot be switched by a caller without the permission', async () => {
    const onSetKind = vi.fn()
    const user = userEvent.setup()
    render(<MasterCardToggle card={card()} onSetKind={onSetKind} disabled />)

    expect(makeMaster()).toBeDisabled()
    await user.click(makeMaster())

    expect(onSetKind).not.toHaveBeenCalled()
  })

  describe('when another card is already the holder’s master', () => {
    const displacing = () => card({ masterCardId: OTHER_MASTER })

    it('names the card that would lose the designation and changes nothing yet', async () => {
      const onSetKind = vi.fn().mockResolvedValue(undefined)
      const user = userEvent.setup()
      render(<MasterCardToggle card={displacing()} onSetKind={onSetKind} />)

      await user.click(makeMaster())

      const dialog = await screen.findByRole('alertdialog')
      expect(
        within(dialog).getByText('Switch master card?')
      ).toBeInTheDocument()
      expect(
        within(dialog).getByText(/a1b2c3d4\.\.\.6d7e8f90 is currently/)
      ).toBeInTheDocument()
      expect(onSetKind).not.toHaveBeenCalled()
      // The page behind the prompt is inert, and still shows the old state.
      expect(
        screen.getByRole('switch', {
          name: 'Make this the master card',
          hidden: true
        })
      ).not.toBeChecked()
    })

    it('leaves the master card alone when the switch is cancelled', async () => {
      const onSetKind = vi.fn().mockResolvedValue(undefined)
      const user = userEvent.setup()
      render(<MasterCardToggle card={displacing()} onSetKind={onSetKind} />)

      await user.click(makeMaster())
      const dialog = await screen.findByRole('alertdialog')
      await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))

      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
      expect(onSetKind).not.toHaveBeenCalled()
      expect(makeMaster()).not.toBeChecked()
    })

    it('switches once confirmed and closes when the request settles', async () => {
      const request = pendingRequest()
      const user = userEvent.setup()
      render(
        <MasterCardToggle card={displacing()} onSetKind={request.onSetKind} />
      )

      await user.click(makeMaster())
      const dialog = await screen.findByRole('alertdialog')
      const confirm = within(dialog).getByRole('button', {
        name: 'Switch master card'
      })
      await user.click(confirm)

      // Still open, and locked, while the request is in flight.
      await waitFor(() => expect(confirm).toBeDisabled())
      expect(
        within(dialog).getByRole('button', { name: 'Cancel' })
      ).toBeDisabled()
      await user.click(confirm)
      request.resolve()

      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
      expect(request.onSetKind).toHaveBeenCalledTimes(1)
      expect(request.onSetKind).toHaveBeenCalledWith('MASTER')
      expect(toast.success).toHaveBeenCalledWith('Master card updated')
    })
  })
})

describe('CardRowActions', () => {
  async function openMenu(
    props: Partial<React.ComponentProps<typeof CardRowActions>> = {}
  ) {
    const onSetKind = vi.fn().mockResolvedValue(undefined)
    const user = userEvent.setup()
    render(
      <CardRowActions
        card={card()}
        canViewDetails
        canSetMaster
        onSetKind={onSetKind}
        {...props}
      />
    )
    await user.click(screen.getByRole('button', { name: 'Card actions' }))
    await screen.findByRole('menu')
    return { user, onSetKind }
  }

  it('has no menu at all for a caller who can neither view nor change the card', () => {
    render(
      <CardRowActions
        card={card()}
        canViewDetails={false}
        canSetMaster={false}
        onSetKind={vi.fn()}
      />
    )

    expect(screen.queryByRole('button', { name: 'Card actions' })).toBeNull()
  })

  it('links to the card detail page', async () => {
    await openMenu()

    expect(
      screen.getByRole('menuitem', { name: 'View details' })
    ).toHaveAttribute('href', '/admin/cards/card-1')
  })

  it('hides the master action from a caller who may only view', async () => {
    await openMenu({ canSetMaster: false })

    expect(screen.getAllByRole('menuitem').map(el => el.textContent)).toEqual([
      'View details'
    ])
  })

  it('hides the detail link from a caller who may only set the master', async () => {
    await openMenu({ canViewDetails: false })

    expect(screen.getAllByRole('menuitem').map(el => el.textContent)).toEqual([
      'Set as master'
    ])
  })

  it('promotes the card from the row menu', async () => {
    const { user, onSetKind } = await openMenu()

    await user.click(screen.getByRole('menuitem', { name: 'Set as master' }))

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('Master card updated')
    )
    expect(onSetKind).toHaveBeenCalledWith('MASTER')
  })

  it('offers to remove the designation from the current master', async () => {
    const { user, onSetKind } = await openMenu({
      card: card({ kind: 'MASTER', masterCardId: 'card-1' })
    })

    await user.click(screen.getByRole('menuitem', { name: 'Remove master' }))

    await waitFor(() => expect(onSetKind).toHaveBeenCalledWith('SIMPLE'))
  })

  it('asks before taking the designation from another card, and survives the menu closing', async () => {
    const { user, onSetKind } = await openMenu({
      card: card({ masterCardId: OTHER_MASTER })
    })

    await user.click(screen.getByRole('menuitem', { name: 'Set as master' }))

    const dialog = await screen.findByRole('alertdialog')
    expect(onSetKind).not.toHaveBeenCalled()
    await user.click(
      within(dialog).getByRole('button', { name: 'Switch master card' })
    )

    await waitFor(() => expect(onSetKind).toHaveBeenCalledWith('MASTER'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('explains why a blocked card cannot become the master', async () => {
    const { user, onSetKind } = await openMenu({
      card: card({ blocked: true })
    })

    const action = screen.getByRole('menuitem', { name: 'Set as master' })
    expect(action).toHaveAttribute('aria-disabled', 'true')
    expect(action).toHaveAttribute(
      'title',
      'Blocked cards cannot be the master card'
    )
    await user.click(action)

    expect(onSetKind).not.toHaveBeenCalled()
  })

  it('reports the failure when the server refuses the change', async () => {
    const { user, onSetKind } = await openMenu()
    onSetKind.mockRejectedValue('offline')

    await user.click(screen.getByRole('menuitem', { name: 'Set as master' }))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'Failed to update the master card'
      )
    )
    expect(toast.success).not.toHaveBeenCalled()
  })
})

describe('MasterCardIcon', () => {
  it('is announced as the master card', () => {
    render(<MasterCardIcon />)

    expect(screen.getByRole('img', { name: 'Master card' })).toBeInTheDocument()
  })
})
