import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { resetHarness, respond } from '@/tests/helpers/client-hooks'

vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)

import { WizardShell } from '@/components/admin/backup/wizard-shell'
import { clearApiCache } from '@/lib/client/hooks/use-api'

const STEPS = [
  { key: 'file', label: 'File' },
  { key: 'review', label: 'Review' },
  { key: 'done', label: 'Done' }
]

function mount(props: Partial<React.ComponentProps<typeof WizardShell>> = {}) {
  const onClose = vi.fn()
  const view = render(
    <WizardShell steps={STEPS} currentIndex={0} onClose={onClose} {...props}>
      <p>Step body</p>
    </WizardShell>
  )
  return { onClose, ...view }
}

beforeEach(() => {
  clearApiCache()
  resetHarness()
  respond('get', '/api/settings', {})
})

describe('WizardShell', () => {
  it('presents the step as a modal dialog and marks where the admin is', () => {
    mount({ currentIndex: 1 })

    const dialog = screen.getByRole('dialog')
    expect(dialog).toHaveAttribute('aria-modal', 'true')
    expect(within(dialog).getByText('Step body')).toBeInTheDocument()
    const steps = within(dialog).getAllByRole('listitem')
    expect(steps.map(step => step.getAttribute('aria-current'))).toEqual([
      null,
      'step',
      null
    ])
    expect(steps[1]).toHaveTextContent('Review')
  })

  it('closes from the close button and from Escape', async () => {
    const user = userEvent.setup()
    const { onClose } = mount()

    await user.click(screen.getByRole('button', { name: 'Close' }))
    await user.keyboard('{Escape}')

    expect(onClose).toHaveBeenCalledTimes(2)
  })

  it('cannot be closed by button or Escape while the step is busy', async () => {
    const user = userEvent.setup()
    const { onClose } = mount({ closeDisabled: true })

    expect(screen.getByRole('button', { name: 'Close' })).toBeDisabled()
    await user.keyboard('{Escape}')
    await user.keyboard('{Enter}')

    expect(onClose).not.toHaveBeenCalled()
  })

  it('moves focus to the new step so a screen reader starts there', () => {
    const { rerender, onClose } = mount()
    const body = screen.getByText('Step body').parentElement!
    expect(body).toHaveFocus()

    screen.getByRole('button', { name: 'Close' }).focus()
    rerender(
      <WizardShell steps={STEPS} currentIndex={1} onClose={onClose}>
        <p>Step body</p>
      </WizardShell>
    )

    expect(body).toHaveFocus()
  })

  it('stops listening for Escape once it is gone', async () => {
    const user = userEvent.setup()
    const { onClose, unmount } = mount()

    unmount()
    await user.keyboard('{Escape}')

    expect(onClose).not.toHaveBeenCalled()
  })
})
