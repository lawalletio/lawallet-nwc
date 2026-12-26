import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { server } from '@/tests/mocks/server'
import {
  resetHarness,
  respond,
  respondError,
  settle
} from '@/tests/helpers/client-hooks'

vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)

const toast = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  message: vi.fn()
}))
vi.mock('sonner', () => ({ toast }))

import { VerifyProtocolsDialog } from '@/components/admin/verify-protocols-dialog'
import type { VerifyAddressProtocolsResult } from '@/lib/client/hooks/use-addresses'

// The happy path (every address fixed), the empty list and the Stop button
// are covered by `verify-protocols-dialog.test.tsx`; this file covers what
// the operator is told when the scan fails, changes nothing or loses a
// protocol, and what closing does mid-scan.

type Flags = VerifyAddressProtocolsResult['protocols']['protocols']

const ADDRESSES = '/api/lightning-addresses'
const VERIFY = '/api/lightning-addresses/verify-protocols'
const ALL_ON: Flags = {
  lud16: true,
  nip05: true,
  lud21: true,
  nip57: true,
  lud12: true
}

function result(
  username: string,
  before: Flags,
  after: Flags
): VerifyAddressProtocolsResult {
  const envelope = (protocols: Flags) => ({
    protocols,
    source: 'alias' as const,
    reason: null,
    provider: `${username}@primal.net`
  })
  return {
    username,
    mode: 'ALIAS',
    redirect: `${username}@primal.net`,
    probed: true,
    persisted: true,
    error: null,
    previous: envelope(before),
    protocols: envelope(after)
  }
}

/** Answers each verification from a per-username table; unknown names 502. */
function verifyWith(
  answers: Record<string, VerifyAddressProtocolsResult | string>
) {
  const asked: string[] = []
  server.use(
    http.post(`*${VERIFY}`, async ({ request }) => {
      const { username } = (await request.json()) as { username: string }
      asked.push(username)
      const answer = answers[username]
      return typeof answer === 'string'
        ? HttpResponse.json({ error: { message: answer } }, { status: 502 })
        : HttpResponse.json(answer)
    })
  )
  return asked
}

function renderDialog() {
  const props = { onOpenChange: vi.fn(), onComplete: vi.fn() }
  const view = render(
    <VerifyProtocolsDialog open domain="lawallet.io" {...props} />
  )
  return {
    ...props,
    open: () =>
      view.rerender(
        <VerifyProtocolsDialog open domain="lawallet.io" {...props} />
      ),
    close: () =>
      view.rerender(
        <VerifyProtocolsDialog open={false} domain="lawallet.io" {...props} />
      )
  }
}

/**
 * The figure under a label in the summary strip, which opens the dialog body
 * (the same word may label an address further down).
 */
const stat = (label: string) =>
  screen.getAllByText(label)[0].parentElement?.textContent?.replace(label, '')

beforeEach(() => {
  resetHarness()
  toast.success.mockReset()
  toast.error.mockReset()
  toast.message.mockReset()
})

describe('VerifyProtocolsDialog — outcomes', () => {
  it('says why the scan could not start and verifies nothing', async () => {
    respondError('get', ADDRESSES, 503, 'Database is unreachable')
    const asked = verifyWith({})
    const { onComplete } = renderDialog()

    expect(
      await screen.findByText('Database is unreachable')
    ).toBeInTheDocument()
    expect(toast.error).toHaveBeenCalledWith('Database is unreachable')
    await settle()
    expect(asked).toHaveLength(0)
    expect(onComplete).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull()
  })

  it('keeps scanning past an address that fails and reports it with the reason', async () => {
    respond('get', ADDRESSES, [{ username: 'broken' }, { username: 'alice' }])
    const asked = verifyWith({
      broken: 'Alias target timed out',
      alice: result('alice', ALL_ON, ALL_ON)
    })
    const { onComplete } = renderDialog()

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith(
        'Verified 2 addresses (1 with errors)'
      )
    )
    expect(asked).toEqual(['broken', 'alice'])
    expect(stat('Scanned')).toBe('2')
    expect(stat('Failed')).toBe('1')
    const failed = within(
      screen.getByText('broken@lawallet.io').closest('li') as HTMLElement
    )
    expect(failed.getByText('Alias target timed out')).toBeInTheDocument()
    expect(failed.getByText('Failed')).toBeInTheDocument()
    // The address that verified cleanly is not listed among the problems.
    expect(screen.queryByText('alice@lawallet.io')).toBeNull()
    expect(onComplete).toHaveBeenCalledTimes(1)
  })

  it('says nothing changed when every address already had the right protocols', async () => {
    respond('get', ADDRESSES, [{ username: 'alice' }])
    verifyWith({ alice: result('alice', ALL_ON, ALL_ON) })
    renderDialog()

    expect(
      await screen.findByText('No protocol values changed')
    ).toBeInTheDocument()
    expect(toast.success).toHaveBeenCalledWith('Verified 1 addresses')
    expect(stat('Fixed')).toBe('0')
    expect(stat('Changed')).toBe('0')
    expect(screen.queryByText('alice@lawallet.io')).toBeNull()
  })

  it('flags an address that lost a protocol as changed, not fixed', async () => {
    respond('get', ADDRESSES, [{ username: 'carol' }])
    verifyWith({
      carol: result('carol', ALL_ON, { ...ALL_ON, nip57: false })
    })
    renderDialog()

    const entry = within(
      (await screen.findByText('carol@lawallet.io')).closest(
        'li'
      ) as HTMLElement
    )
    expect(entry.getByText('Changed')).toBeInTheDocument()
    expect(entry.queryByText('Fixed')).toBeNull()
    expect(entry.getByLabelText('on')).toBeInTheDocument()
    expect(entry.getByLabelText('off')).toBeInTheDocument()
    expect(screen.getByText('−1 lost')).toBeInTheDocument()
    expect(stat('Fixed')).toBe('0')
    expect(stat('Changed')).toBe('1')
    expect(toast.success).toHaveBeenCalledWith('Verified 1 addresses')
  })

  it('counts a protocol that was never probed and came back unsupported as checked', async () => {
    respond('get', ADDRESSES, [{ username: 'dave' }])
    verifyWith({
      dave: result(
        'dave',
        { ...ALL_ON, lud21: null },
        { ...ALL_ON, lud21: false }
      )
    })
    renderDialog()

    const entry = within(
      (await screen.findByText('dave@lawallet.io')).closest('li') as HTMLElement
    )
    expect(entry.getByText('Fixed')).toBeInTheDocument()
    expect(entry.getByLabelText('unknown')).toBeInTheDocument()
    expect(screen.getByText('+1 checked')).toBeInTheDocument()
    expect(screen.queryByText(/valid$/)).toBeNull()
  })

  it('hands control back with Close once the scan is done', async () => {
    respond('get', ADDRESSES, [{ username: 'alice' }])
    verifyWith({ alice: result('alice', ALL_ON, ALL_ON) })
    const user = userEvent.setup()
    const { onOpenChange } = renderDialog()
    await screen.findByText('Done')

    await user.click(screen.getAllByRole('button', { name: 'Close' })[0])

    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  describe('while the scan is running', () => {
    /** Two addresses; the first verification waits until released. */
    function slowScan() {
      respond('get', ADDRESSES, [{ username: 'alice' }, { username: 'bob' }])
      let release!: () => void
      const gate = new Promise<void>(resolve => (release = resolve))
      const asked: string[] = []
      server.use(
        http.post(`*${VERIFY}`, async ({ request }) => {
          const { username } = (await request.json()) as { username: string }
          asked.push(username)
          if (username === 'alice') await gate
          return HttpResponse.json(result(username, ALL_ON, ALL_ON))
        })
      )
      return { asked, release }
    }

    it('shows which address is being probed and how many are left', async () => {
      const { release } = slowScan()
      renderDialog()

      expect(await screen.findByText('alice@lawallet.io')).toBeInTheDocument()
      expect(screen.getByText('Now scanning')).toBeInTheDocument()
      expect(screen.getByText('0 / 2')).toBeInTheDocument()
      expect(
        screen.getByText('1 remaining · probing alice')
      ).toBeInTheDocument()
      release()

      expect(await screen.findByText('Done')).toBeInTheDocument()
      expect(screen.getByText('2 / 2')).toBeInTheDocument()
    })

    it('cannot be dismissed with Escape', async () => {
      const { release } = slowScan()
      const user = userEvent.setup()
      const { onOpenChange } = renderDialog()
      await screen.findByText('Now scanning')

      // The first Escape only closes the tooltip of the focused chip.
      await user.keyboard('{Escape}')
      await user.keyboard('{Escape}')

      expect(onOpenChange).not.toHaveBeenCalled()
      release()
      await screen.findByText('Done')
    })

    it('verifies no further address once the parent closes it', async () => {
      const { asked, release } = slowScan()
      const { close } = renderDialog()
      await screen.findByRole('button', { name: 'Stop' })

      close()
      release()
      await settle(60)

      expect(asked).toEqual(['alice'])
      expect(toast.success).not.toHaveBeenCalled()
    })

    /** The list of addresses waits until released. */
    function slowList() {
      let release!: () => void
      const gate = new Promise<void>(resolve => (release = resolve))
      server.use(
        http.get(`*${ADDRESSES}`, async () => {
          await gate
          return HttpResponse.json([{ username: 'alice' }])
        })
      )
      const asked = verifyWith({ alice: result('alice', ALL_ON, ALL_ON) })
      return { asked, release }
    }

    it('verifies nothing when it was closed before the list arrived', async () => {
      const { asked, release } = slowList()
      const { close } = renderDialog()
      close()
      release()
      await settle(60)
      expect(asked).toEqual([])
    })

    it('says nothing when the list fails after it was closed', async () => {
      let release!: () => void
      const gate = new Promise<void>(resolve => (release = resolve))
      const answered = vi.fn()
      server.use(
        http.get(`*${ADDRESSES}`, async () => {
          await gate
          answered()
          return HttpResponse.json(
            { error: { message: 'Database is unreachable' } },
            { status: 503 }
          )
        })
      )
      const { close } = renderDialog()
      await settle(30)
      close()
      release()
      await waitFor(() => expect(answered).toHaveBeenCalled())
      await settle(60)

      expect(toast.error).not.toHaveBeenCalled()
    })

    it('stops the scan when it is closed with its button', async () => {
      const { asked, release } = slowScan()
      const user = userEvent.setup()
      const { onOpenChange } = renderDialog()
      await screen.findByText('Now scanning')

      await user.click(screen.getByRole('button', { name: 'Close' }))
      expect(onOpenChange).toHaveBeenCalledWith(false)
      release()
      await settle(60)

      expect(asked).toEqual(['alice'])
    })

    it('leaves the screen to the new scan when it is opened again mid-scan', async () => {
      const { release } = slowScan()
      const { close, open } = renderDialog()
      await screen.findByText('Now scanning')
      close()
      open()
      release()

      expect(await screen.findByText('Done')).toBeInTheDocument()
      expect(screen.getByText('2 / 2')).toBeInTheDocument()
      expect(toast.success).toHaveBeenCalledExactlyOnceWith(
        'Verified 2 addresses'
      )
    })

    it('verifies each address once when it is opened again before the list arrived', async () => {
      const { asked, release } = slowList()
      const { close, open } = renderDialog()
      await settle(30)
      close()
      open()
      release()
      await screen.findByText('Done')
      await settle(60)
      expect(asked).toEqual(['alice'])
    })
  })
})
