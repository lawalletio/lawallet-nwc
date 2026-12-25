import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

// These routes only unwrap what Next hands them and pass it to one screen,
// which has its own tests: the screen here shows the props it was given.
vi.mock('@/components/wallet/activity/activity-detail-screen', () => ({
  ActivityDetailScreen: (props: { paymentHash: string; from?: string }) => (
    <output aria-label="activity detail">{JSON.stringify(props)}</output>
  )
}))
vi.mock('@/components/activate/activate-client', () => ({
  ActivateClient: (props: { tokenId: string }) => (
    <output aria-label="activate">{JSON.stringify(props)}</output>
  )
}))
vi.mock('@/components/wallet/claim/claim-address-screen', () => ({
  ClaimAddressScreen: (props: Record<string, unknown>) => (
    <output aria-label="claim username">{JSON.stringify(props)}</output>
  )
}))
vi.mock('@/components/withdraw-link/claim-landing', () => ({
  ClaimLanding: (props: { token: string }) => (
    <output aria-label="withdraw link">{JSON.stringify(props)}</output>
  )
}))

import ActivityDetailPage from '@/app/wallet/(app)/activity/[paymentHash]/page'
import ActivatePage, {
  metadata as activateMetadata
} from '@/app/wallet/activate/[id]/page'
import ClaimUsernamePage from '@/app/wallet/(app)/claim-username/page'
import WithdrawLinkPage, {
  metadata as withdrawMetadata
} from '@/app/w/[token]/page'
import WalletLayout from '@/app/wallet/layout'
import { I18nProvider, useT } from '@/lib/client/i18n'

const given = (name: string) =>
  JSON.parse(screen.getByRole('status', { name }).textContent ?? '')

describe('/wallet/activity/[paymentHash]', () => {
  it('opens the transaction named in the URL and remembers where the user came from', async () => {
    render(
      await ActivityDetailPage({
        params: Promise.resolve({ paymentHash: 'ab12' }),
        searchParams: Promise.resolve({ from: 'card' })
      })
    )

    expect(given('activity detail')).toEqual({
      paymentHash: 'ab12',
      from: 'card'
    })
  })

  it('takes the first origin when the URL repeats it, and none when it is absent', async () => {
    const { unmount } = render(
      await ActivityDetailPage({
        params: Promise.resolve({ paymentHash: 'ab12' }),
        searchParams: Promise.resolve({ from: ['home', 'card'] })
      })
    )
    expect(given('activity detail')).toEqual({
      paymentHash: 'ab12',
      from: 'home'
    })
    unmount()

    render(
      await ActivityDetailPage({
        params: Promise.resolve({ paymentHash: 'ab12' }),
        searchParams: Promise.resolve({})
      })
    )
    expect(given('activity detail')).toEqual({ paymentHash: 'ab12' })
  })
})

describe('/wallet/activate/[id]', () => {
  it('starts the claim for the activation token in the URL', async () => {
    render(await ActivatePage({ params: Promise.resolve({ id: 'token-7' }) }))

    expect(given('activate')).toEqual({ tokenId: 'token-7' })
  })

  it('keeps the one-time activation link out of search indexes', () => {
    expect(activateMetadata.robots).toEqual({ index: false, follow: false })
  })
})

describe('/wallet/claim-username', () => {
  it('passes the activation context, the free bonus and the suggested username', async () => {
    render(
      await ClaimUsernamePage({
        searchParams: Promise.resolve({
          from: 'activate',
          bonus: '1',
          username: 'satoshi'
        })
      })
    )

    expect(given('claim username')).toEqual({
      fromActivate: true,
      freeBonus: true,
      initialUsername: 'satoshi'
    })
  })

  it('takes the first username when the URL repeats it', async () => {
    render(
      await ClaimUsernamePage({
        searchParams: Promise.resolve({ username: ['satoshi', 'hal'] })
      })
    )

    expect(given('claim username')).toMatchObject({
      initialUsername: 'satoshi'
    })
  })

  it('grants no bonus or activation context unless the URL says exactly so', async () => {
    render(
      await ClaimUsernamePage({
        searchParams: Promise.resolve({ from: 'settings', bonus: 'true' })
      })
    )

    expect(given('claim username')).toEqual({
      fromActivate: false,
      freeBonus: false
    })
  })
})

describe('/w/[token]', () => {
  it('opens the landing for the withdraw link in the URL', async () => {
    render(
      await WithdrawLinkPage({ params: Promise.resolve({ token: 'tok_9' }) })
    )

    expect(given('withdraw link')).toEqual({ token: 'tok_9' })
  })

  it('gives the landing its dictionary', async () => {
    const page = await WithdrawLinkPage({
      params: Promise.resolve({ token: 'tok_9' })
    })

    expect(page.type).toBe(I18nProvider)
  })

  it('keeps the bearer URL out of search indexes and out of the Referer header', () => {
    expect(withdrawMetadata.robots).toEqual({ index: false, follow: false })
    expect(withdrawMetadata.referrer).toBe('no-referrer')
  })
})

describe('wallet layout', () => {
  it('gives wallet pages their dictionary and sets the document language', () => {
    function Screen() {
      return <p>{useT().common.cancel}</p>
    }
    document.documentElement.lang = ''
    render(
      <WalletLayout>
        <Screen />
      </WalletLayout>
    )

    expect(screen.getByText('Cancel')).toBeInTheDocument()
    expect(document.documentElement.lang).toBe('en')
  })
})
