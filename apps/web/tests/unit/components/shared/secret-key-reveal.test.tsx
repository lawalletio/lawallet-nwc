import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const mocks = vi.hoisted(() => ({
  toastSuccess: vi.fn(),
  toastError: vi.fn()
}))

vi.mock('sonner', () => ({
  toast: { success: mocks.toastSuccess, error: mocks.toastError }
}))

import { SecretKeyReveal } from '@/components/shared/secret-key-reveal'

const NSEC = 'nsec1qqqsyqcyq5rqwzqfpg9scrgwpugpzysnzs23v9ccrydpk8qarc0sc9vl2e'

beforeEach(() => {
  mocks.toastSuccess.mockReset()
  mocks.toastError.mockReset()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('SecretKeyReveal', () => {
  it('keeps the key hidden until the user asks to see it, and hides it again on request', async () => {
    const user = userEvent.setup()
    render(<SecretKeyReveal nsec={NSEC} />)

    expect(
      screen.queryByRole('button', { name: 'Hide private key' })
    ).toBeNull()

    await user.click(screen.getByRole('button', { name: 'Reveal private key' }))
    expect(screen.getByText(NSEC)).toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Reveal private key' })
    ).toBeNull()

    await user.click(screen.getByRole('button', { name: 'Hide private key' }))
    expect(
      screen.getByRole('button', { name: 'Reveal private key' })
    ).toBeInTheDocument()
  })

  it('does not put the key in the page before the user reveals it', () => {
    render(<SecretKeyReveal nsec={NSEC} />)
    expect(screen.queryByText(NSEC)).toBeNull()
  })

  it('copies the key without having to reveal it and confirms the copy', async () => {
    const user = userEvent.setup()
    render(<SecretKeyReveal nsec={NSEC} />)

    await user.click(screen.getByRole('button', { name: 'Copy private key' }))

    expect(await navigator.clipboard.readText()).toBe(NSEC)
    expect(mocks.toastSuccess).toHaveBeenCalledWith('Private key copied')
    expect(screen.getByRole('button', { name: 'Copied' })).toBeInTheDocument()
    expect(mocks.toastError).not.toHaveBeenCalled()
  })

  it('offers the copy again two seconds after confirming it', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    render(<SecretKeyReveal nsec={NSEC} />)

    await user.click(screen.getByRole('button', { name: 'Copy private key' }))
    expect(screen.getByRole('button', { name: 'Copied' })).toBeInTheDocument()

    act(() => {
      vi.advanceTimersByTime(2000)
    })
    expect(
      screen.getByRole('button', { name: 'Copy private key' })
    ).toBeInTheDocument()
  })

  it('tells the user to write the key down when the clipboard refuses', async () => {
    const user = userEvent.setup()
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(
      new DOMException('denied', 'NotAllowedError')
    )
    render(<SecretKeyReveal nsec={NSEC} />)

    await user.click(screen.getByRole('button', { name: 'Copy private key' }))

    expect(mocks.toastError).toHaveBeenCalledWith(
      'Copy failed — please reveal and write down the key'
    )
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'Copied' })).toBeNull()
  })

  it('has no acknowledgment when the caller does not gate on one', () => {
    render(<SecretKeyReveal nsec={NSEC} />)
    expect(screen.queryByRole('checkbox')).toBeNull()
  })

  it('reports the "I have saved it" acknowledgment both ways', async () => {
    const user = userEvent.setup()
    const onConfirmedChange = vi.fn()
    const { rerender } = render(
      <SecretKeyReveal
        nsec={NSEC}
        confirmed={false}
        onConfirmedChange={onConfirmedChange}
      />
    )
    const acknowledgment = screen.getByRole('checkbox', {
      name: /I've saved my private key\. I understand that if I lose it/
    })
    expect(acknowledgment).not.toBeChecked()

    await user.click(acknowledgment)
    expect(onConfirmedChange).toHaveBeenLastCalledWith(true)

    rerender(
      <SecretKeyReveal
        nsec={NSEC}
        confirmed
        onConfirmedChange={onConfirmedChange}
      />
    )
    expect(acknowledgment).toBeChecked()

    await user.click(acknowledgment)
    expect(onConfirmedChange).toHaveBeenLastCalledWith(false)
  })

  it("words the acknowledgment the caller's way", () => {
    render(
      <SecretKeyReveal
        nsec={NSEC}
        confirmed={false}
        onConfirmedChange={vi.fn()}
        confirmLabel="I exported my key"
      />
    )
    expect(
      screen.getByRole('checkbox', { name: 'I exported my key' })
    ).toBeInTheDocument()
  })

  it('locks copy and acknowledgment while the caller is busy, but still lets the user look', async () => {
    const user = userEvent.setup()
    const onConfirmedChange = vi.fn()
    render(
      <SecretKeyReveal
        nsec={NSEC}
        disabled
        confirmed={false}
        onConfirmedChange={onConfirmedChange}
      />
    )

    expect(
      screen.getByRole('button', { name: 'Copy private key' })
    ).toBeDisabled()
    expect(screen.getByRole('checkbox')).toBeDisabled()
    await user.click(screen.getByRole('checkbox'))
    expect(onConfirmedChange).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'Reveal private key' }))
    expect(
      screen.getByRole('button', { name: 'Hide private key' })
    ).toBeInTheDocument()
  })
})
