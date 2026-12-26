import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { respond } from '@/tests/helpers/client-hooks'
import { nav, resetPage, signInAs } from '@/tests/helpers/admin-page'
import { Role } from '@/lib/auth/permissions'

vi.mock('next/navigation', async () =>
  (await import('@/tests/helpers/admin-page')).navigationMock()
)
vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/admin-page')).authContextMock()
)
// The login methods have their own tests: here they only say where they are.
vi.mock('@/components/admin/login-modal', () => ({
  LoginStepContent: (props: {
    step: string
    claimUsername: string
    onStepChange: (step: string) => void
    onBunkerBusyChange: (busy: boolean) => void
    onEmailSentChange: (sent: boolean) => void
  }) => (
    <div>
      <p>
        Login step {props.step} for {props.claimUsername}
      </p>
      <button onClick={() => props.onStepChange('nostr')}>Nostr</button>
      <button onClick={() => props.onStepChange('nostr-create')}>
        New key
      </button>
      <button onClick={() => props.onBunkerBusyChange(true)}>
        Wait for the signer
      </button>
    </div>
  )
}))

import { ClaimDialog } from '@/components/landing/claim-dialog'
import { clearApiCache } from '@/lib/client/hooks/use-api'

const CHECK = '/api/lightning-addresses/check'
const REGISTER = '/admin/addresses/register?username=ana'

function mount() {
  const user = userEvent.setup()
  const onOpenChange = vi.fn()
  const dialog = (open = true) => (
    <ClaimDialog open={open} onOpenChange={onOpenChange} domain="wallet.test" />
  )
  const view = render(dialog())
  return {
    user,
    onOpenChange,
    show: (open = true) => view.rerender(dialog(open))
  }
}

const field = () => screen.getByRole('textbox', { name: 'Username' })
const next = () => screen.getByRole('button', { name: 'Continue' })
const back = () => screen.getByRole('button', { name: 'Back' })

beforeEach(() => {
  clearApiCache()
  resetPage()
  signInAs(null, { status: 'unauthenticated' })
  respond('get', '/api/settings', { domain: 'wallet.test' })
  respond('get', CHECK, { available: true })
})

describe('picking a name on the landing page', () => {
  it('keeps only what an address may hold', async () => {
    const { user } = mount()
    await user.type(field(), 'Ana-María.99@wallet.test')
    expect(field()).toHaveValue('anamara99wallett')
  })

  it('does not go on with a name somebody has', async () => {
    respond('get', CHECK, { available: false })
    const { user } = mount()
    await user.type(field(), 'ana')

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'This username is already taken'
    )
    expect(next()).toBeDisabled()
    await user.type(field(), '{Enter}')
    expect(field()).toBeInTheDocument()
  })

  it('says a free name is free', async () => {
    const { user } = mount()
    await user.type(field(), 'ana')
    expect(await screen.findByText('Available')).toBeInTheDocument()
    expect(screen.queryByText('Taken')).toBeNull()
  })

  it('asks for a name when Enter is pressed on an empty field', async () => {
    const { user } = mount()
    await user.type(field(), '{Enter}')
    expect(screen.getByRole('alert')).toHaveTextContent('Username is required')

    await user.type(field(), 'a')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('takes somebody signed in straight to registering it', async () => {
    signInAs(Role.USER)
    const { user } = mount()
    await user.type(field(), 'ana')
    await waitFor(() => expect(next()).toBeEnabled())
    await user.click(next())

    expect(nav.router.push).toHaveBeenCalledExactlyOnceWith(REGISTER)
    expect(screen.queryByText(/Login step/)).toBeNull()
  })
})

describe('signing in to keep the name', () => {
  async function atLogin() {
    const view = mount()
    await view.user.type(field(), 'ana')
    await waitFor(() => expect(next()).toBeEnabled())
    await view.user.click(next())
    expect(screen.getByText('Login step choose for ana')).toBeInTheDocument()
    expect(nav.router.push).not.toHaveBeenCalled()
    return view
  }

  it('registers the name as soon as the session starts, and only once', async () => {
    const { show } = await atLogin()
    signInAs(Role.USER)
    show()
    show()
    await waitFor(() =>
      expect(nav.router.push).toHaveBeenCalledExactlyOnceWith(REGISTER)
    )
  })

  it('goes back one step at a time, with the name still there', async () => {
    const { user } = await atLogin()
    await user.click(screen.getByRole('button', { name: 'New key' }))
    await user.click(back())
    expect(screen.getByText('Login step nostr for ana')).toBeInTheDocument()
    await user.click(back())
    expect(screen.getByText('Login step choose for ana')).toBeInTheDocument()
    await user.click(back())
    expect(field()).toHaveValue('ana')
  })

  it('offers no way back while the signer is being asked', async () => {
    const { user } = await atLogin()
    await user.click(
      screen.getByRole('button', { name: 'Wait for the signer' })
    )
    expect(screen.queryByRole('button', { name: 'Back' })).toBeNull()
  })

  it('starts over the next time it is opened', async () => {
    const { user, show, onOpenChange } = await atLogin()
    await user.click(screen.getByRole('button', { name: 'Close' }))
    expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false)

    show(false)
    await new Promise(resolve => setTimeout(resolve, 250))
    show()
    expect(field()).toHaveValue('')
  })
})
