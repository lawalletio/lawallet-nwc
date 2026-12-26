import { beforeEach, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { auth, resetHarness, respond } from '@/tests/helpers/client-hooks'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() })
}))
vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)

import { WalletShell } from '@/components/wallet/wallet-shell'
import { clearApiCache } from '@/lib/client/hooks/use-api'
import { sendActions, useSendFlow } from '@/lib/client/wallet-flow-store'

const signIn = (user: string, pubkey: string) => {
  auth.pubkey = pubkey
  auth.jwt = `h.${btoa(JSON.stringify({ userId: user }))}.s`
}
function Form() {
  return (
    <>
      <input aria-label="Holder" />
      <p data-testid="amount">{useSendFlow().amountSats}</p>
    </>
  )
}
const shell = () => (
  <WalletShell>
    <Form />
  </WalletShell>
)

beforeEach(() => {
  clearApiCache()
  resetHarness()
  sendActions.reset()
  respond('get', '/api/users/me', {})
})

async function fillIn() {
  const view = render(shell())
  await userEvent.type(screen.getByLabelText('Holder'), 'Ana')
  sendActions.setAmount(500)
  return () => view.rerender(shell())
}

it('starts the screen again for another account', async () => {
  signIn('user-a', 'a')
  const refresh = await fillIn()

  signIn('user-c', 'c')
  refresh()

  expect(screen.getByLabelText('Holder')).toHaveValue('')
  expect(screen.getByTestId('amount')).toBeEmptyDOMElement()

  // And keeps what the new account enters.
  await userEvent.type(screen.getByLabelText('Holder'), 'Beto')
  refresh()
  expect(screen.getByLabelText('Holder')).toHaveValue('Beto')
})

it.each([
  ['shows another of its pubkeys', 'user-a', 'user-a', 'b'],
  ['gets its user id after the first sign-in', 'a', 'user-a', 'a'],
  ['renews its token', 'user-a', 'user-a', 'a']
])('keeps the screen when the account %s', async (_, before, after, pubkey) => {
  signIn(before, 'a')
  const refresh = await fillIn()

  signIn(after, pubkey)
  refresh()

  expect(screen.getByLabelText('Holder')).toHaveValue('Ana')
  expect(screen.getByTestId('amount')).toHaveTextContent('500')
})

it('keeps what a visitor chose before the first sign-in', () => {
  auth.status = 'unauthenticated'
  auth.pubkey = auth.jwt = null
  sendActions.setAmount(500)
  const view = render(shell())

  auth.status = 'authenticated'
  signIn('a', 'a')
  view.rerender(shell())

  expect(screen.getByTestId('amount')).toHaveTextContent('500')
})
