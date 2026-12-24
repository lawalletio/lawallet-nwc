import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'

// The real player is a WASM canvas that cannot run here. This stand-in hands
// the component a player it can drive, like the library's ref callback does.
const lottie = vi.hoisted(() => ({
  player: null as ReturnType<typeof makePlayer> | null,
  setWasmUrl: vi.fn()
}))

function makePlayer(isLoaded: boolean, duration = 5) {
  const listeners = new Map<string, Set<() => void>>()
  return {
    isLoaded,
    duration,
    totalFrames: 300,
    setFrame: vi.fn(),
    setSpeed: vi.fn(),
    play: vi.fn(),
    pause: vi.fn(),
    stop: vi.fn(),
    addEventListener: (type: string, listener: () => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type)?.add(listener)
    },
    removeEventListener: (type: string, listener: () => void) => {
      listeners.get(type)?.delete(listener)
    },
    emit(type: string) {
      listeners.get(type)?.forEach(listener => listener())
    },
    attached: () => listeners.has('play')
  }
}

vi.mock('@lottiefiles/dotlottie-react', async () => {
  const { useEffect } = await import('react')
  return {
    setWasmUrl: lottie.setWasmUrl,
    DotLottieReact: ({
      dotLottieRefCallback,
      data: _data,
      autoplay: _autoplay,
      loop: _loop,
      ...rest
    }: {
      dotLottieRefCallback: (player: unknown) => void
      data: ArrayBuffer
      autoplay: boolean
      loop: boolean
    }) => {
      useEffect(() => {
        dotLottieRefCallback(lottie.player)
      }, [dotLottieRefCallback])
      return <canvas {...rest} />
    }
  }
})

const preload = vi.hoisted(() => vi.fn())
vi.mock('@/lib/client/treasure-chest-cache', () => ({
  DOTLOTTIE_WASM_SRC: '/animations/player.wasm',
  preloadTreasureChest: preload
}))

import { TreasureChest } from '@/components/wallet/withdraw/treasure-chest'

const CHEST = 'Treasure chest opening'

async function mount(
  props: Partial<Parameters<typeof TreasureChest>[0]> = {},
  player = makePlayer(true)
) {
  lottie.player = player
  const view = render(
    <TreasureChest play={false} reduced={false} runId={0} {...props} />
  )
  await screen.findByRole('img', { name: CHEST })
  await waitFor(() => expect(player.attached()).toBe(true))
  return { player, ...view }
}

beforeEach(() => {
  // The component renders an empty box under NODE_ENV=test.
  vi.stubEnv('NODE_ENV', 'development')
  preload.mockReset()
  preload.mockResolvedValue(new ArrayBuffer(8))
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('TreasureChest', () => {
  it('holds the closed first frame while the claim is still in flight', async () => {
    const onStart = vi.fn()
    const { player } = await mount({ play: false, onStart })

    expect(player.pause).toHaveBeenCalled()
    expect(player.setFrame).toHaveBeenLastCalledWith(0)
    expect(player.play).not.toHaveBeenCalled()

    // A stray play event must not start the count.
    act(() => player.emit('play'))
    expect(onStart).not.toHaveBeenCalled()
  })

  it('plays once from the first frame and reports how long picture and sound run', async () => {
    const onStart = vi.fn()
    const { player } = await mount({ play: true, onStart })

    expect(player.setFrame).toHaveBeenLastCalledWith(0)
    expect(player.play).toHaveBeenCalledTimes(1)
    // A 5 s clip is played 1.1 s shorter.
    expect(player.setSpeed.mock.calls[0][0]).toBeCloseTo(5 / 3.9)

    act(() => player.emit('play'))
    act(() => player.emit('play'))

    expect(onStart).toHaveBeenCalledTimes(1)
    const timing = onStart.mock.calls[0][0]
    expect(timing.visualSec).toBeCloseTo(3.9)
    expect(timing.soundSec).toBeCloseTo(4.1)
  })

  it('waits for the animation to load before playing it', async () => {
    const player = makePlayer(false)
    await mount({ play: true }, player)
    expect(player.play).not.toHaveBeenCalled()

    // A load event that fires before the file is ready changes nothing.
    act(() => player.emit('load'))
    expect(player.play).not.toHaveBeenCalled()

    player.isLoaded = true
    act(() => player.emit('load'))

    expect(player.play).toHaveBeenCalledTimes(1)
  })

  it('plays again from the start on a new run', async () => {
    const onStart = vi.fn()
    const { player, rerender } = await mount({ play: true, onStart })
    act(() => player.emit('play'))

    rerender(<TreasureChest play reduced={false} runId={1} onStart={onStart} />)
    act(() => player.emit('play'))

    expect(player.play).toHaveBeenCalledTimes(2)
    expect(onStart).toHaveBeenCalledTimes(2)
  })

  it('shows the open chest without playing under reduced motion', async () => {
    const onStart = vi.fn()
    const { player } = await mount({ play: true, reduced: true, onStart })

    expect(player.setFrame).toHaveBeenLastCalledWith(299)
    expect(player.play).not.toHaveBeenCalled()
    act(() => player.emit('play'))
    expect(onStart).not.toHaveBeenCalled()
  })

  it('never squeezes a very short clip below 0.4 s', async () => {
    const onStart = vi.fn()
    const short = makePlayer(true, 1)
    await mount({ play: true, onStart }, short)
    act(() => short.emit('play'))

    expect(onStart.mock.calls[0][0].visualSec).toBeCloseTo(0.4)
    expect(onStart.mock.calls[0][0].soundSec).toBeCloseTo(0.6)
  })

  it('leaves the chest out when its file cannot be loaded, without failing the claim', async () => {
    preload.mockRejectedValue(new Error('offline'))
    render(<TreasureChest play reduced={false} runId={0} />)

    await act(async () => {
      await Promise.resolve()
    })

    expect(screen.queryByRole('img', { name: CHEST })).toBeNull()
  })

  it('ignores a file that arrives after the screen was left', async () => {
    let deliver: (buffer: ArrayBuffer) => void = () => undefined
    preload.mockReturnValue(
      new Promise<ArrayBuffer>(resolve => {
        deliver = resolve
      })
    )
    const { unmount } = render(<TreasureChest play reduced={false} runId={0} />)

    unmount()
    await act(async () => {
      deliver(new ArrayBuffer(8))
    })

    expect(screen.queryByRole('img', { name: CHEST })).toBeNull()
  })
})
