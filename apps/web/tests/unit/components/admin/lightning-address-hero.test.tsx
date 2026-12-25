import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

import { LightningAddressHero } from '@/components/admin/lightning-address-hero'

const ADDRESS = 'satoshi@lawallet.io'
const pill = () =>
  screen.getByRole('button', { name: 'Copy your Lightning Address' })
const configure = () => screen.queryByRole('link', { name: 'Configure' })

/** A page served without a secure context has no async clipboard API. */
function withoutClipboardApi(execCommand: () => boolean) {
  Object.defineProperty(navigator, 'clipboard', {
    value: undefined,
    configurable: true
  })
  const command = vi.fn(execCommand)
  document.execCommand = command
  return command
}

beforeEach(() => {
  toast.success.mockReset()
  toast.error.mockReset()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('LightningAddressHero', () => {
  it('shows the address under its label', () => {
    render(<LightningAddressHero address={ADDRESS} />)

    expect(screen.getByText('Your Lightning Address')).toBeInTheDocument()
    expect(pill()).toHaveTextContent('satoshi@lawallet.io')
  })

  it('drops the label when the caller passes an empty one', () => {
    render(<LightningAddressHero address={ADDRESS} label="" />)

    expect(screen.queryByText('Your Lightning Address')).toBeNull()
    expect(pill()).toHaveTextContent('satoshi@lawallet.io')
  })

  it('flags an address whose domain is not configured yet', () => {
    render(<LightningAddressHero address="satoshi@undefined" />)

    expect(screen.getByText('Needs domain setup')).toBeInTheDocument()
    expect(pill()).toHaveTextContent('satoshi@…')
    expect(pill()).not.toHaveTextContent('undefined')
  })

  it('does not flag a configured address', () => {
    render(<LightningAddressHero address={ADDRESS} />)

    expect(screen.queryByText('Needs domain setup')).toBeNull()
  })

  describe('copying', () => {
    it('puts the full address on the clipboard and confirms it', async () => {
      const user = userEvent.setup()
      render(<LightningAddressHero address={ADDRESS} />)

      await user.click(pill())

      await waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith('Copied to clipboard')
      )
      expect(await navigator.clipboard.readText()).toBe(ADDRESS)
      expect(toast.error).not.toHaveBeenCalled()
    })

    it('says the copy failed when the browser refuses clipboard access', async () => {
      const user = userEvent.setup()
      vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(
        new DOMException('Write permission denied.', 'NotAllowedError')
      )
      render(<LightningAddressHero address={ADDRESS} />)

      await user.click(pill())

      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith('Copy failed')
      )
      expect(toast.success).not.toHaveBeenCalled()
    })

    describe('without the async clipboard API', () => {
      const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
      const originalExecCommand = document.execCommand

      afterEach(() => {
        if (original) Object.defineProperty(navigator, 'clipboard', original)
        else delete (navigator as { clipboard?: unknown }).clipboard
        document.execCommand = originalExecCommand
      })

      it('falls back to the legacy copy command and cleans up after itself', async () => {
        const command = withoutClipboardApi(() => true)
        render(<LightningAddressHero address={ADDRESS} />)

        fireEvent.click(pill())

        expect(command).toHaveBeenCalledWith('copy')
        await waitFor(() =>
          expect(toast.success).toHaveBeenCalledWith('Copied to clipboard')
        )
        // The off-screen field used for the copy is not left in the page.
        expect(screen.queryByDisplayValue(ADDRESS)).toBeNull()
      })

      it('says the copy failed when the legacy command reports failure', async () => {
        withoutClipboardApi(() => false)
        render(<LightningAddressHero address={ADDRESS} />)

        fireEvent.click(pill())

        await waitFor(() =>
          expect(toast.error).toHaveBeenCalledWith('Copy failed')
        )
        expect(toast.success).not.toHaveBeenCalled()
      })

      it('says the copy failed when the legacy command throws', async () => {
        withoutClipboardApi(() => {
          throw new Error('execCommand is not supported')
        })
        render(<LightningAddressHero address={ADDRESS} />)

        fireEvent.click(pill())

        await waitFor(() =>
          expect(toast.error).toHaveBeenCalledWith('Copy failed')
        )
        expect(toast.success).not.toHaveBeenCalled()
      })
    })
  })

  describe('the Configure shortcut', () => {
    const HREF = '/admin/addresses/satoshi'

    it('stays hidden until the address is clicked, then leaves after four seconds', async () => {
      vi.useFakeTimers()
      render(<LightningAddressHero address={ADDRESS} configureHref={HREF} />)
      expect(configure()).toBeNull()

      fireEvent.click(pill())

      expect(configure()).toHaveAttribute('href', HREF)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3999)
      })
      expect(configure()).toBeInTheDocument()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1)
      })
      expect(configure()).toBeNull()
    })

    it('stays for four seconds after the latest click', async () => {
      vi.useFakeTimers()
      render(<LightningAddressHero address={ADDRESS} configureHref={HREF} />)

      fireEvent.click(pill())
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000)
      })
      fireEvent.click(pill())
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000)
      })

      expect(configure()).toBeInTheDocument()
    })

    it('is not offered where there is nothing to configure', async () => {
      const user = userEvent.setup()
      render(<LightningAddressHero address={ADDRESS} />)

      await user.click(pill())

      expect(screen.queryByText('Configure')).toBeNull()
    })
  })
})
