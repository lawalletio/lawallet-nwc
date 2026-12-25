import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import {
  getPaymentSound,
  playPaymentCueSound,
  playPaymentSuccessSound,
  setPaymentSound,
  usePaymentSound
} from '@/lib/client/payment-sound'
import { blockStorage } from '@/tests/helpers/blocked-storage'

const KEY = 'lawallet-payment-sound:v1'

function stubAudio(play: () => Promise<void> = () => Promise.resolve()) {
  const created: string[] = []
  vi.stubGlobal(
    'Audio',
    class {
      constructor(src: string) {
        created.push(src)
      }
      play = play
    }
  )
  return created
}

function chimeContext(state: AudioContextState = 'running') {
  const contexts: { state: AudioContextState }[] = []
  const started = vi.fn()
  class FakeAudioContext {
    state = state
    currentTime = 0
    destination = {}
    resume = vi.fn(() => Promise.resolve())
    constructor() {
      contexts.push(this)
    }
    createOscillator() {
      return {
        type: '',
        frequency: {
          setValueAtTime: vi.fn(),
          exponentialRampToValueAtTime: vi.fn()
        },
        connect: vi.fn(),
        start: started,
        stop: vi.fn()
      }
    }
    createGain() {
      return {
        gain: {
          setValueAtTime: vi.fn(),
          exponentialRampToValueAtTime: vi.fn()
        },
        connect: vi.fn()
      }
    }
  }
  return { FakeAudioContext, contexts, started }
}

/** The chime keeps one AudioContext per page: a fresh copy forgets it. */
async function freshModule() {
  vi.resetModules()
  return import('@/lib/client/payment-sound')
}

beforeEach(() => {
  window.localStorage.clear()
  vi.stubGlobal('AudioContext', undefined)
  vi.stubGlobal('webkitAudioContext', undefined)
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('payment sound preference', () => {
  it('follows a change made in another tab and ignores unrelated keys', () => {
    const { result } = renderHook(() => usePaymentSound())
    window.localStorage.setItem(KEY, 'chime')

    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: 'unrelated' }))
    })
    expect(result.current).toBe('off')

    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: KEY }))
    })
    expect(result.current).toBe('chime')
  })

  it('stays silent when the preference cannot be read', () => {
    window.localStorage.setItem(KEY, 'bananero')
    blockStorage('localStorage', ['getItem'])
    const created = stubAudio()

    expect(getPaymentSound()).toBe('off')
    playPaymentSuccessSound()
    expect(created).toEqual([])
  })

  it('does not throw when the preference cannot be saved', () => {
    blockStorage('localStorage', ['setItem'])

    expect(() => setPaymentSound('chime')).not.toThrow()
  })
})

describe('playPaymentSuccessSound', () => {
  it('plays the stored choice when none is given', () => {
    const created = stubAudio()
    setPaymentSound('bananero')

    playPaymentSuccessSound()

    expect(created).toEqual(['/sounds/sapeee-el-bananero.mp3'])
  })

  it('plays nothing while the preference is off, whatever the device supports', () => {
    const created = stubAudio()
    const chime = chimeContext()
    vi.stubGlobal('AudioContext', chime.FakeAudioContext)

    playPaymentSuccessSound()

    expect(created).toEqual([])
    expect(chime.contexts).toHaveLength(0)
  })

  it('swallows an autoplay refusal of the audio file', async () => {
    const play = vi.fn(() =>
      Promise.reject(new DOMException('no gesture', 'NotAllowedError'))
    )
    stubAudio(play)

    expect(() => playPaymentSuccessSound('bananero')).not.toThrow()
    await Promise.resolve()

    expect(play).toHaveBeenCalledOnce()
  })

  it('is silent where the Audio element does not exist', () => {
    vi.stubGlobal('Audio', undefined)

    expect(() => playPaymentSuccessSound('bananero')).not.toThrow()
  })

  it('is silent where the browser has no AudioContext for the chime', () => {
    expect(() => playPaymentSuccessSound('chime')).not.toThrow()
  })

  it('uses the prefixed Safari AudioContext for the chime', async () => {
    const chime = chimeContext()
    vi.stubGlobal('webkitAudioContext', chime.FakeAudioContext)
    const sound = await freshModule()

    sound.playPaymentSuccessSound('chime')

    expect(chime.contexts).toHaveLength(1)
    expect(chime.started).toHaveBeenCalledOnce()
  })

  it('opens a new context when the previous one was closed by the browser', async () => {
    const chime = chimeContext()
    vi.stubGlobal('AudioContext', chime.FakeAudioContext)
    const sound = await freshModule()

    sound.playPaymentSuccessSound('chime')
    chime.contexts[0].state = 'closed'
    sound.playPaymentSuccessSound('chime')

    expect(chime.contexts).toHaveLength(2)
    expect(chime.started).toHaveBeenCalledTimes(2)
  })
})

describe('playPaymentCueSound', () => {
  it('plays once per payment and again for a different payment', () => {
    const created = stubAudio()
    setPaymentSound('bananero')

    playPaymentCueSound('edges:payment-1')
    playPaymentCueSound('edges:payment-1')
    playPaymentCueSound('edges:payment-2')

    expect(created).toHaveLength(2)
  })

  it('does not replay an old payment when the sound is turned on later', () => {
    const created = stubAudio()

    playPaymentCueSound('edges:while-muted')
    setPaymentSound('bananero')
    playPaymentCueSound('edges:while-muted')

    expect(created).toEqual([])
  })
})
