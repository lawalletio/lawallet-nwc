import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  auth,
  resetHarness,
  respond,
  respondError,
  respondNetworkFailure,
  settle
} from '@/tests/helpers/client-hooks'

const router = vi.hoisted(() => ({
  replace: vi.fn(),
  push: vi.fn(),
  back: vi.fn(),
  prefetch: vi.fn()
}))
vi.mock('next/navigation', () => ({ useRouter: () => router }))
vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)
// The sign-up panel has its own tests: here it only reports that a sign-in
// was started.
vi.mock('@/components/activate/inline-auth', () => ({
  InlineAuth: ({ onAuthStart }: { onAuthStart: () => void }) => (
    <button onClick={onAuthStart}>Sign up inline</button>
  )
}))

import { ActivateClient } from '@/components/activate/activate-client'
import { postAuthPath } from '@/lib/client/pending-activation'
import { readActivationBonus } from '@/lib/client/activation-bonus-notice'

const TOKEN_ID = 'deadbeefcafe0123deadbeefcafe0123'
const PREVIEW = `/api/activation-tokens/${TOKEN_ID}`
const CLAIM = `${PREVIEW}/claim`
const BACK_TO_CARD = `/wallet/activate/${TOKEN_ID}`

const CARD = {
  id: 'card-1',
  title: 'Blue card',
  kind: 'SIMPLE',
  design: { id: 'design-1', imageUrl: 'https://img/blue.png', description: '' }
}

function preview(overrides: Record<string, unknown> = {}) {
  return {
    tokenId: TOKEN_ID,
    qrKind: 'ONE_TIME',
    status: 'PENDING',
    card: CARD,
    ...overrides
  }
}

function show(overrides: Record<string, unknown> = {}) {
  respond('get', PREVIEW, preview(overrides))
  render(<ActivateClient tokenId={TOKEN_ID} />)
}

async function activate(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name: 'Activate' }))
}

beforeEach(() => {
  resetHarness()
  for (const fn of Object.values(router)) fn.mockReset()
  localStorage.clear()
  sessionStorage.clear()
})

describe('ActivateClient — the activation link', () => {
  it('calls an unknown token an invalid link', async () => {
    respondError('get', PREVIEW, 404, 'Activation token not found')
    render(<ActivateClient tokenId={TOKEN_ID} />)

    expect(
      await screen.findByText('This activation link is invalid.')
    ).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Activate' })).toBeNull()
    // Nothing to come back to after a sign-in.
    expect(postAuthPath('/wallet')).toBe('/wallet')
  })

  it('offers a retry after a server failure and shows the card once it loads', async () => {
    respondError('get', PREVIEW, 503, 'Maintenance')
    const user = userEvent.setup()
    render(<ActivateClient tokenId={TOKEN_ID} />)

    expect(
      await screen.findByText('Could not load this card.')
    ).toBeInTheDocument()
    expect(screen.queryByText('This activation link is invalid.')).toBeNull()

    respond('get', PREVIEW, preview())
    await user.click(screen.getByRole('button', { name: 'Try again' }))

    expect(
      await screen.findByRole('button', { name: 'Activate' })
    ).toBeInTheDocument()
    expect(screen.queryByText('Could not load this card.')).toBeNull()
  })

  it('offers a retry when the server cannot be reached at all', async () => {
    respondNetworkFailure('get', PREVIEW)
    render(<ActivateClient tokenId={TOKEN_ID} />)

    expect(
      await screen.findByText('Could not load this card.')
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled()
  })

  it('sends the holder of an already activated card to the wallet instead of claiming again', async () => {
    const claims = respond('post', CLAIM, { card: CARD })
    const user = userEvent.setup()
    show({ status: 'CLAIMED' })

    expect(await screen.findByText('Already activated')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Activate' })).toBeNull()

    await user.click(screen.getByRole('button', { name: 'Open wallet' }))
    expect(router.push).toHaveBeenCalledWith('/wallet')
    expect(claims).toHaveLength(0)
  })

  it.each([
    ['EXPIRED', 'Activation expired'],
    ['REVOKED', 'Link revoked']
  ])(
    'offers nothing to do with a %s link, and forgets it',
    async (status, heading) => {
      // A card opened earlier from this QR, while it was still claimable.
      localStorage.setItem(
        'lawallet:pending-activation',
        JSON.stringify({ tokenId: TOKEN_ID, at: Date.now() })
      )
      show({ status })

      expect(await screen.findByText(heading)).toBeInTheDocument()
      expect(screen.queryByRole('button')).toBeNull()
      await waitFor(() => expect(postAuthPath('/wallet')).toBe('/wallet'))
    }
  )

  it('does not offer to activate a QR kind it cannot claim', async () => {
    show({ qrKind: 'FOREVER' })

    expect(await screen.findByText('Not supported yet')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Activate' })).toBeNull()
    expect(postAuthPath('/wallet')).toBe('/wallet')
  })
})

describe('ActivateClient — claiming the card', () => {
  it('remembers a claimable card so a sign-in elsewhere comes back to it, until it is claimed', async () => {
    respond('post', CLAIM, { card: CARD })
    const user = userEvent.setup()
    show()
    await screen.findByRole('button', { name: 'Activate' })

    expect(postAuthPath('/wallet')).toBe(BACK_TO_CARD)

    await activate(user)
    expect(await screen.findByText('Card activated.')).toBeInTheDocument()
    expect(postAuthPath('/wallet')).toBe('/wallet')
  })

  it('claims once, shows the linked card and opens the wallet', async () => {
    const claims = respond('post', CLAIM, { card: CARD })
    const user = userEvent.setup()
    show()
    await activate(user)

    expect(await screen.findByText('Card activated.')).toBeInTheDocument()
    expect(
      screen.getByText(/is now linked to your wallet and ready to tap-to-pay/)
    ).toBeInTheDocument()
    expect(claims).toHaveLength(1)
    expect(claims[0].body).toEqual({ remoteWalletId: null })
    expect(claims[0].authorization).toBe('Bearer test.jwt.token')

    await user.click(screen.getByRole('button', { name: 'Open wallet' }))
    expect(router.push).toHaveBeenCalledWith('/wallet')
  })

  it('continues to the free address claim when the account has no address yet', async () => {
    respond('post', CLAIM, {
      card: CARD,
      needsLightningAddress: true,
      bonuses: { freeLightningAddress: true }
    })
    const user = userEvent.setup()
    show()
    await activate(user)

    await user.click(
      await screen.findByRole('button', { name: 'Claim your address' })
    )
    expect(router.push).toHaveBeenCalledWith(
      '/wallet/claim-username?from=activate&bonus=1'
    )
  })

  it('does not promise a free address when the claim granted none', async () => {
    respond('post', CLAIM, { card: CARD, needsLightningAddress: true })
    const user = userEvent.setup()
    show()
    await activate(user)

    await user.click(
      await screen.findByRole('button', { name: 'Claim your address' })
    )
    expect(router.push).toHaveBeenCalledWith(
      '/wallet/claim-username?from=activate'
    )
  })

  it('announces a sats bonus only when the server says it was paid', async () => {
    respond('post', CLAIM, {
      card: CARD,
      bonuses: { sats: { granted: true, amountSats: 2100 } }
    })
    const user = userEvent.setup()
    show()
    await activate(user)

    expect(
      await screen.findByText('2,100 sats are already in your balance.')
    ).toBeInTheDocument()
    expect(readActivationBonus()).toBe(2100)
  })

  it('says nothing about a bonus that was configured but not paid', async () => {
    respond('post', CLAIM, {
      card: CARD,
      bonuses: { sats: { granted: false, amountSats: 2100 } }
    })
    const user = userEvent.setup()
    show()
    await activate(user)

    expect(await screen.findByText('Card activated.')).toBeInTheDocument()
    expect(screen.queryByText(/already in your balance/)).toBeNull()
  })

  it('shows why the claim was refused and lets the user try again', async () => {
    const refused = respondError('post', CLAIM, 503, 'Wallet service is down')
    const user = userEvent.setup()
    show()
    await activate(user)

    expect(
      await screen.findByText('Wallet service is down')
    ).toBeInTheDocument()
    expect(screen.queryByText('Card activated.')).toBeNull()
    // Not a "someone else has it" failure: no detour to the wallet.
    expect(screen.queryByRole('button', { name: 'Open wallet' })).toBeNull()
    expect(postAuthPath('/wallet')).toBe(BACK_TO_CARD)

    const claims = respond('post', CLAIM, { card: CARD })
    await activate(user)
    expect(await screen.findByText('Card activated.')).toBeInTheDocument()
    expect(refused).toHaveLength(1)
    expect(claims).toHaveLength(1)
  })

  it('points to the wallet when the card was claimed in the meantime', async () => {
    respondError('post', CLAIM, 409, 'Token already claimed')
    const user = userEvent.setup()
    show()
    await activate(user)

    expect(await screen.findByText('Token already claimed')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Open wallet' }))
    expect(router.push).toHaveBeenCalledWith('/wallet')
  })

  it('claims on its own once an inline sign-up finishes, and not before', async () => {
    const claims = respond('post', CLAIM, { card: CARD })
    const user = userEvent.setup()
    auth.status = 'unauthenticated'
    respond('get', PREVIEW, preview())
    const { rerender } = render(<ActivateClient tokenId={TOKEN_ID} />)
    await user.click(
      await screen.findByRole('button', { name: 'Sign up inline' })
    )
    await settle()
    expect(claims).toHaveLength(0)

    // The auth provider re-renders its consumers when the session lands.
    auth.status = 'authenticated'
    rerender(<ActivateClient tokenId={TOKEN_ID} />)

    expect(await screen.findByText('Card activated.')).toBeInTheDocument()
    expect(claims).toHaveLength(1)
  })

  it('offers neither activation nor sign-up while the session is still being restored', async () => {
    const claims = respond('post', CLAIM, { card: CARD })
    auth.status = 'loading'
    show()

    expect(await screen.findByText('Activate your card')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Activate' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Sign up inline' })).toBeNull()
    await settle()
    expect(claims).toHaveLength(0)
  })
})
