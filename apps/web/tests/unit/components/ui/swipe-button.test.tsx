import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SwipeButton } from '@/components/ui/swipe-button'

// The thumb is 52 px wide, so it travels 100: it confirms from 70 on.
const TRACK = 152

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(TRACK)
})
afterEach(() => vi.restoreAllMocks())

function mount(props: { disabled?: boolean; onConfirm?: () => void } = {}) {
  const onConfirm = vi.fn(props.onConfirm)
  const { container } = render(
    <SwipeButton
      label="Swipe to pay"
      activeLabel="Paying"
      loadingLabel="Sending"
      disabled={props.disabled}
      onConfirm={onConfirm}
    />
  )
  const thumb = container.querySelector<HTMLElement>('.lw-fill')!
  return { onConfirm, thumb, track: thumb.parentElement! }
}

/** Presses the thumb at `from`, moves to `to`, and lets go. */
async function drag(thumb: HTMLElement, from: number, to: number) {
  fireEvent.mouseDown(thumb, { clientX: from })
  fireEvent.mouseMove(window, { clientX: to })
  await act(async () => void fireEvent.mouseUp(window))
}

const at = (thumb: HTMLElement) => thumb.style.transform

it('confirms once when the thumb is dragged most of the way', async () => {
  let finish = () => {}
  const { onConfirm, thumb } = mount({
    onConfirm: () => new Promise<void>(resolve => (finish = resolve)) as never
  })

  await drag(thumb, 10, 80)

  expect(onConfirm).toHaveBeenCalledOnce()
  expect(screen.getByText('Sending')).toBeInTheDocument()
  // It goes to the end of the track, and a second swipe does nothing.
  expect(at(thumb)).toBe('translateX(100px)')
  await drag(thumb, 10, 110)
  await act(async () => finish())
  await drag(thumb, 10, 110)
  expect(onConfirm).toHaveBeenCalledOnce()
})

it('goes back without confirming when it is let go too early', async () => {
  const { onConfirm, thumb } = mount()

  await drag(thumb, 10, 79)

  expect(onConfirm).not.toHaveBeenCalled()
  expect(at(thumb)).toBe('translateX(0px)')
  expect(screen.getByText('Swipe to pay')).toBeInTheDocument()
})

it('follows the pointer inside the track only', () => {
  const { thumb } = mount()

  fireEvent.mouseDown(thumb, { clientX: 10 })
  expect(screen.getByText('Paying')).toBeInTheDocument()
  fireEvent.mouseMove(window, { clientX: 40 })
  expect(at(thumb)).toBe('translateX(30px)')
  fireEvent.mouseMove(window, { clientX: 500 })
  expect(at(thumb)).toBe('translateX(100px)')
  fireEvent.mouseMove(window, { clientX: -50 })
  expect(at(thumb)).toBe('translateX(0px)')
})

it('is not confirmed by a pointer that passes over it', async () => {
  const { onConfirm, thumb } = mount()

  fireEvent.mouseMove(window, { clientX: 110 })
  await act(async () => void fireEvent.mouseUp(window))

  expect(onConfirm).not.toHaveBeenCalled()
  expect(at(thumb)).toBe('translateX(0px)')
})

it('works with a finger', async () => {
  const { onConfirm, track } = mount()

  fireEvent.touchStart(track, { touches: [{ clientX: 5 }] })
  fireEvent.touchMove(track, { touches: [{ clientX: 95 }] })
  await act(async () => void fireEvent.touchEnd(track))

  expect(onConfirm).toHaveBeenCalledOnce()
})

it('does not move while it is disabled', async () => {
  const { onConfirm, thumb } = mount({ disabled: true })

  await drag(thumb, 10, 110)

  expect(onConfirm).not.toHaveBeenCalled()
  expect(at(thumb)).toBe('translateX(0px)')
})
