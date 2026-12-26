import type { Ref } from 'react'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { respond, respondError } from '@/tests/helpers/client-hooks'
import { resetPage } from '@/tests/helpers/admin-page'

vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/admin-page')).authContextMock()
)
vi.mock('qrcode.react', () => ({
  QRCodeSVG: ({ ref, value }: { ref?: Ref<SVGSVGElement>; value: string }) => (
    <svg ref={ref} data-testid="qr" data-value={value} />
  )
}))
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

import { BoltcardQrDialog } from '@/components/admin/boltcard-qr-dialog'
import { CardActivationDialog } from '@/components/admin/card-activation-dialog'
import { CardWipeDialog } from '@/components/admin/card-wipe-dialog'

const TOKENS = '/api/cards/card-1/write-token'
const ACTIVATIONS = '/api/cards/card-1/activation-tokens'
const WIPE = '/api/cards/card-1/wipe'
const LINK = 'https://wallet.test/link/'

const button = (name: string | RegExp) => screen.getByRole('button', { name })
const qr = async () => (await screen.findByTestId('qr')).dataset.value

/** Each mint gives another link: token 1, token 2… */
const mintsTokens = () =>
  respond('post', TOKENS, seen => ({
    url: `${LINK}${seen.length}`,
    expiresAt: '2026-06-01T12:00:00.000Z'
  }))
const mintsActivations = () =>
  respond('post', ACTIVATIONS, seen => ({
    tokenId: `t${seen.length}`,
    qrPayload: `${LINK}${seen.length}`,
    qrKind: 'ONE_TIME',
    expiresAt: null
  }))

beforeEach(() => {
  vi.clearAllMocks()
  resetPage()
})
afterEach(() => vi.restoreAllMocks())

describe('BoltcardQrDialog', () => {
  const props = { cardId: 'card-1', onOpenChange: vi.fn() }

  it('shows a link of its own each time it opens, and none while closed', async () => {
    const mints = mintsTokens()
    const { rerender } = render(<BoltcardQrDialog {...props} open={false} />)
    expect(mints).toHaveLength(0)

    rerender(<BoltcardQrDialog {...props} open />)
    expect(await qr()).toBe(`${LINK}1`)

    rerender(<BoltcardQrDialog {...props} open={false} />)
    rerender(<BoltcardQrDialog {...props} open />)
    await waitFor(async () => expect(await qr()).toBe(`${LINK}2`))
  })

  it('copies the link', async () => {
    mintsTokens()
    const user = userEvent.setup()
    render(<BoltcardQrDialog {...props} open />)
    await qr()
    const writeText = vi.spyOn(navigator.clipboard, 'writeText')

    await user.click(button('Copy URL'))
    expect(writeText).toHaveBeenCalledWith(`${LINK}1`)
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('URL copied')
    )

    writeText.mockRejectedValue(new Error('denied'))
    await user.click(button('Copy URL'))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Could not copy')
    )
  })

  it.each([
    [409, 'Already used', /already been tapped/],
    [500, 'Database is down', /^Database is down$/]
  ])('says why there is no link (%i)', async (status, message, shown) => {
    respondError('post', TOKENS, status, message)
    render(<BoltcardQrDialog {...props} open />)

    expect(await screen.findByText(shown)).toBeVisible()
    expect(screen.queryByTestId('qr')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Copy URL' })).toBeNull()
  })
})

describe('CardActivationDialog', () => {
  const props = { cardId: 'card-1', open: true, onOpenChange: vi.fn() }

  it('copies, opens and replaces the link', async () => {
    const mints = mintsActivations()
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    const user = userEvent.setup()
    render(<CardActivationDialog {...props} />)
    expect(await qr()).toBe(`${LINK}1`)
    expect(mints[0].body).toEqual({ qrKind: 'ONE_TIME' })

    const writeText = vi.spyOn(navigator.clipboard, 'writeText')
    await user.click(button('Copy'))
    expect(writeText).toHaveBeenCalledWith(`${LINK}1`)
    await user.click(button('Open'))
    expect(open).toHaveBeenCalledWith(
      `${LINK}1`,
      '_blank',
      'noopener,noreferrer'
    )

    await user.click(button('Regenerate'))
    await waitFor(async () => expect(await qr()).toBe(`${LINK}2`))
  })

  it('says so when the browser blocks the window to print', async () => {
    mintsActivations()
    vi.spyOn(window, 'open').mockReturnValue(null)
    const user = userEvent.setup()
    render(<CardActivationDialog {...props} />)
    await qr()
    await user.click(button('Print'))
    expect(toast.error).toHaveBeenCalledWith(
      'Could not open the print window — check your popup blocker'
    )
  })

  it('offers no new link for a blocked card', async () => {
    respondError('post', ACTIVATIONS, 409, 'This card is blocked')
    render(<CardActivationDialog {...props} />)

    expect(await screen.findByText('This card is blocked')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Regenerate' })).toBeNull()
  })

  it('offers to try again after any other failure', async () => {
    respondError('post', ACTIVATIONS, 500, 'Database is down')
    const user = userEvent.setup()
    render(<CardActivationDialog {...props} />)
    expect(await screen.findByText('Database is down')).toBeVisible()

    mintsActivations()
    await user.click(button('Regenerate'))
    expect(await qr()).toBe(`${LINK}1`)
    expect(screen.queryByText('Database is down')).toBeNull()
  })
})

describe('CardWipeDialog', () => {
  const KEYS = {
    k0: '00'.repeat(16),
    k1: '11'.repeat(16),
    k2: '22'.repeat(16),
    k3: '33'.repeat(16),
    k4: '44'.repeat(16),
    uid: '04aabbccddeeff'
  }
  const mount = (overrides: object = {}) => {
    const onOpenChange = vi.fn()
    const onConfirmDelete = vi.fn()
    const user = userEvent.setup()
    render(
      <CardWipeDialog
        cardId="card-1"
        uid={KEYS.uid}
        open
        deleting={false}
        onOpenChange={onOpenChange}
        onConfirmDelete={onConfirmDelete}
        {...overrides}
      />
    )
    return { user, onOpenChange, onConfirmDelete }
  }

  it('asks for the keys, which unpairs the card, only when told to', async () => {
    const mints = mintsTokens()
    const reads = respond('get', WIPE, KEYS)
    const { user } = mount()
    expect(await qr()).toBe(`${LINK}1`)
    expect(mints[0].path).toBe(`${TOKENS}?purpose=wipe`)
    expect(reads).toHaveLength(0)

    await user.click(button(/^Reveal reset keys/))
    expect(await screen.findByText(KEYS.k3)).toBeVisible()
    expect(reads).toHaveLength(1)

    const writeText = vi.spyOn(navigator.clipboard, 'writeText')
    await user.click(button('Copy JSON'))
    expect(JSON.parse(writeText.mock.calls[0][0])).toEqual({
      action: 'wipe',
      version: 1,
      ...KEYS
    })
    await user.click(button('Copy K3'))
    expect(writeText).toHaveBeenLastCalledWith(KEYS.k3)
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('K3 copied'))
  })

  it('says why the keys or the link could not be had', async () => {
    respondError('post', TOKENS, 500, 'No link')
    respondError('get', WIPE, 500, 'No keys')
    const { user } = mount()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('No link'))

    await user.click(button(/^Reveal reset keys/))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('No keys'))
    expect(button(/^Reveal reset keys/)).toBeEnabled()
  })

  it('removes the card after a second step, which can be left', async () => {
    mintsTokens()
    const { user, onConfirmDelete } = mount()

    await user.click(button('Continue'))
    expect(screen.getByText('Remove this card?')).toBeVisible()
    await user.click(button('Back'))
    expect(screen.getByText('Reset the card')).toBeVisible()
    expect(onConfirmDelete).not.toHaveBeenCalled()

    await user.click(button('Continue'))
    await user.click(button('Confirm removal'))
    expect(onConfirmDelete).toHaveBeenCalledOnce()
  })

  it('keeps no key once closed', async () => {
    mintsTokens()
    respond('get', WIPE, KEYS)
    const { user, onOpenChange } = mount()
    await user.click(button(/^Reveal reset keys/))
    await screen.findByText(KEYS.k3)

    await user.click(button('Cancel'))
    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(screen.queryByText(KEYS.k3)).toBeNull()
  })

  it('cannot be confirmed twice', async () => {
    mintsTokens()
    const { user, onConfirmDelete } = mount({ deleting: true })
    await user.click(button('Continue'))
    expect(button('Confirm removal')).toBeDisabled()
    expect(button('Back')).toBeDisabled()
    await user.click(button('Confirm removal'))
    expect(onConfirmDelete).not.toHaveBeenCalled()
  })
})
