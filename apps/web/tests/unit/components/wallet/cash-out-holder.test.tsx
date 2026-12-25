import { beforeEach, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { server } from '@/tests/mocks/server'
import { auth, resetHarness, respond } from '@/tests/helpers/client-hooks'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() })
}))
vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)
vi.mock('@/lib/client/hooks/use-settings', () => ({
  useSettings: () => ({ data: { integration_alias: 'true' } })
}))

import { NewSwapDialog } from '@/components/admin/swaps/new-swap-dialog'
import { CashOutScreen } from '@/components/wallet/cash-out/cash-out-screen'
import { clearApiCache } from '@/lib/client/hooks/use-api'

const field = (name: string) =>
  document.getElementById(`cash-out-${name}`) as HTMLInputElement
const next = () => screen.getByRole('button', { name: 'Continue' })

beforeEach(() => {
  clearApiCache()
  resetHarness()
  respond('get', '/api/users/me', {})
  respond('get', '/api/wallet/swaps/quote', [
    { provider: 'wapu', sats: 1000, arsPerBtc: 1e9, minArs: null }
  ])
})

it('forgets the account holder when the destination changes', async () => {
  const user = userEvent.setup()
  let answer: (() => void) | undefined
  server.use(
    http.get('*/api/wallet/alias/:alias', async ({ params }) => {
      if (params.alias === 'ana.banco') {
        return HttpResponse.json({ owners: [{ name: 'Ana' }], bank: '1' })
      }
      await new Promise<void>(resolve => (answer = resolve))
      return HttpResponse.json({ error: 'missing' }, { status: 404 })
    })
  )
  render(<CashOutScreen />)
  await user.type(field('amount'), '10000')
  await user.type(field('destination'), 'ana.banco')
  await waitFor(() => expect(field('holder').value).toBe('Ana'))
  await user.click(await screen.findByRole('button', { name: /Wapu/ }))
  expect(next()).toBeEnabled()

  await user.type(field('destination'), '.dos')

  // At once, while the lookup of the new alias has not even started.
  expect(field('holder').value).toBe('')
  expect(screen.queryByText(/Ana/)).toBeNull()
  expect(next()).toBeDisabled()

  await waitFor(() => expect(answer).toBeDefined())
  answer?.()
  expect(await screen.findByText('Account not found')).toBeInTheDocument()
  expect(next()).toBeDisabled()

  // A name typed by hand still works.
  await user.type(field('holder'), 'Beto')
  expect(next()).toBeEnabled()
})

it('forgets a holder typed by hand when the destination changes', async () => {
  const user = userEvent.setup()
  render(<CashOutScreen />)
  await user.type(field('destination'), '0'.repeat(22))
  await user.type(field('holder'), 'Ana')

  await user.type(field('destination'), '{Backspace}1')

  expect(field('holder').value).toBe('')
})

// Another tab can sign in to another account while the form is open.
it('starts the admin wizard again for another account', async () => {
  const user = userEvent.setup()
  const { rerender } = render(
    <NewSwapDialog open onOpenChange={vi.fn()} onCreated={vi.fn()} />
  )
  await user.type(screen.getByLabelText('Alias, CBU or CVU'), '0'.repeat(22))

  auth.pubkey = 'another-pubkey'
  rerender(<NewSwapDialog open onOpenChange={vi.fn()} onCreated={vi.fn()} />)

  expect(screen.getByLabelText('Alias, CBU or CVU')).toHaveValue('')
})
