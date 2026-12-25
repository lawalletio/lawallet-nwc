import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock
} from 'vitest'

type ClaimSound = typeof import('@/lib/client/claim-sound')

interface FakeSource {
  kind: 'oscillator' | 'noise'
  startAt: number
  stopAt: number
  stop: Mock<() => void>
  end: () => void
}

/** Records every node the sting schedules. */
function fakeAudio(state: AudioContextState = 'running') {
  const sources: FakeSource[] = []
  const resume = vi.fn(() => Promise.resolve())
  const contexts: unknown[] = []

  const param = () => ({
    value: 0,
    setValueAtTime: vi.fn(),
    exponentialRampToValueAtTime: vi.fn(),
    cancelScheduledValues: vi.fn()
  })

  function source(kind: FakeSource['kind']) {
    let ended: (() => void) | null = null
    const record: FakeSource = {
      kind,
      startAt: -1,
      stopAt: -1,
      // The first call schedules the natural end; later calls are stops.
      stop: vi.fn<() => void>(),
      end: () => ended?.()
    }
    sources.push(record)
    return {
      type: 'sine',
      buffer: null,
      frequency: param(),
      connect: vi.fn(),
      start: (at: number) => {
        record.startAt = at
      },
      stop: (at?: number) => {
        if (record.stopAt < 0 && at !== undefined) record.stopAt = at
        else record.stop()
      },
      addEventListener: (_type: string, listener: () => void) => {
        ended = listener
      }
    }
  }

  class FakeAudioContext {
    state = state
    currentTime = 10
    sampleRate = 100
    destination = {}
    resume = resume
    constructor() {
      contexts.push(this)
    }
    createGain() {
      return { gain: param(), connect: vi.fn() }
    }
    createOscillator() {
      return source('oscillator')
    }
    createBufferSource() {
      return source('noise')
    }
    createBuffer(_channels: number, length: number) {
      return { getChannelData: () => new Float32Array(length) }
    }
    createBiquadFilter() {
      return { type: '', frequency: param(), Q: param(), connect: vi.fn() }
    }
  }

  return { FakeAudioContext, sources, resume, contexts }
}

/** The module keeps one AudioContext for the page, so each case gets its own copy. */
async function load(): Promise<ClaimSound> {
  vi.resetModules()
  return import('@/lib/client/claim-sound')
}

beforeEach(() => {
  vi.stubGlobal('AudioContext', undefined)
  vi.stubGlobal('webkitAudioContext', undefined)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('claim sound without audio', () => {
  it('does nothing, and never blocks the claim, when the browser has no AudioContext', async () => {
    const sound = await load()

    expect(() => {
      sound.unlockClaimSound()
      sound.playClaimCelebration()
      sound.stopClaimSound()
    }).not.toThrow()
  })

  it('stays silent when the audio device cannot be opened', async () => {
    vi.stubGlobal(
      'AudioContext',
      class {
        constructor() {
          throw new DOMException('no audio hardware', 'NotSupportedError')
        }
      }
    )
    const sound = await load()

    expect(() => {
      sound.unlockClaimSound()
      sound.playClaimCelebration()
    }).not.toThrow()
  })

  it('lets the animation run when the browser refuses to schedule the sound', async () => {
    const audio = fakeAudio()
    audio.FakeAudioContext.prototype.createOscillator = () => {
      throw new DOMException('context closed', 'InvalidStateError')
    }
    vi.stubGlobal('AudioContext', audio.FakeAudioContext)
    const sound = await load()

    expect(() => sound.playClaimCelebration(true)).not.toThrow()
  })
})

describe('unlockClaimSound', () => {
  it('resumes a suspended context on the withdraw click', async () => {
    const audio = fakeAudio('suspended')
    vi.stubGlobal('AudioContext', audio.FakeAudioContext)
    const sound = await load()

    sound.unlockClaimSound()

    expect(audio.resume).toHaveBeenCalledOnce()
  })

  it('leaves a running context alone and reuses it for the sting', async () => {
    const audio = fakeAudio('running')
    vi.stubGlobal('AudioContext', audio.FakeAudioContext)
    const sound = await load()

    sound.unlockClaimSound()
    sound.playClaimCelebration(true)

    expect(audio.resume).not.toHaveBeenCalled()
    expect(audio.contexts).toHaveLength(1)
  })

  it('falls back to the prefixed Safari constructor', async () => {
    const audio = fakeAudio('suspended')
    vi.stubGlobal('webkitAudioContext', audio.FakeAudioContext)
    const sound = await load()

    sound.unlockClaimSound()

    expect(audio.contexts).toHaveLength(1)
  })
})

describe('playClaimCelebration', () => {
  it('plays only the short chord when motion is reduced', async () => {
    const audio = fakeAudio()
    vi.stubGlobal('AudioContext', audio.FakeAudioContext)
    const sound = await load()

    sound.playClaimCelebration(true)

    expect(audio.sources.map(s => s.kind)).toEqual(Array(4).fill('oscillator'))
  })

  it('fits the whole sting inside the animation and ends the chord on its last frame', async () => {
    const audio = fakeAudio()
    vi.stubGlobal('AudioContext', audio.FakeAudioContext)
    const sound = await load()
    const duration = 5
    const start = 10 + 0.02

    sound.playClaimCelebration(false, duration)

    // Crack and lid impact are noise bursts; 18 coins ring between them and the chord.
    expect(audio.sources.filter(s => s.kind === 'noise')).toHaveLength(2)
    expect(audio.sources.filter(s => s.kind === 'oscillator')).toHaveLength(42)
    const starts = audio.sources.map(s => s.startAt)
    const stops = audio.sources.map(s => s.stopAt)
    expect(Math.min(...starts)).toBeCloseTo(start)
    expect(Math.max(...stops)).toBeLessThanOrEqual(start + duration + 0.03)
    expect(Math.max(...stops)).toBeGreaterThan(start + duration - 0.2)
  })

  it('resumes a context the browser suspended before playing', async () => {
    const audio = fakeAudio('suspended')
    vi.stubGlobal('AudioContext', audio.FakeAudioContext)
    const sound = await load()

    sound.playClaimCelebration(true)

    expect(audio.resume).toHaveBeenCalledOnce()
    expect(audio.sources).toHaveLength(4)
  })

  it('cuts the previous sting instead of layering a second one over it', async () => {
    const audio = fakeAudio()
    vi.stubGlobal('AudioContext', audio.FakeAudioContext)
    const sound = await load()

    sound.playClaimCelebration(true)
    const first = [...audio.sources]
    sound.playClaimCelebration(true)

    expect(first.every(s => s.stop.mock.calls.length === 1)).toBe(true)
    expect(audio.sources).toHaveLength(8)
    expect(
      audio.sources.slice(4).every(s => s.stop.mock.calls.length === 0)
    ).toBe(true)
  })

  it('does not stop again a note that already ended on its own', async () => {
    const audio = fakeAudio()
    vi.stubGlobal('AudioContext', audio.FakeAudioContext)
    const sound = await load()
    sound.playClaimCelebration(true)

    audio.sources[0].end()
    sound.stopClaimSound()

    expect(audio.sources[0].stop).not.toHaveBeenCalled()
    expect(audio.sources[1].stop).toHaveBeenCalledOnce()
  })

  it('keeps stopping the other notes when one of them throws', async () => {
    const audio = fakeAudio()
    vi.stubGlobal('AudioContext', audio.FakeAudioContext)
    const sound = await load()
    sound.playClaimCelebration(true)
    audio.sources[0].stop.mockImplementation(() => {
      throw new DOMException('already stopped', 'InvalidStateError')
    })

    expect(() => sound.stopClaimSound()).not.toThrow()
    expect(audio.sources[3].stop).toHaveBeenCalledOnce()
  })
})

describe('muting', () => {
  it('plays nothing while muted and plays again once unmuted', async () => {
    const audio = fakeAudio()
    vi.stubGlobal('AudioContext', audio.FakeAudioContext)
    const sound = await load()
    expect(sound.claimSoundMuted()).toBe(false)

    sound.setClaimSoundMuted(true)
    sound.playClaimCelebration()
    expect(sound.claimSoundMuted()).toBe(true)
    expect(audio.sources).toHaveLength(0)

    sound.setClaimSoundMuted(false)
    sound.playClaimCelebration(true)
    expect(audio.sources).toHaveLength(4)
  })

  it('silences a sting that is already playing', async () => {
    const audio = fakeAudio()
    vi.stubGlobal('AudioContext', audio.FakeAudioContext)
    const sound = await load()
    sound.playClaimCelebration(true)

    sound.setClaimSoundMuted(true)

    expect(audio.sources.every(s => s.stop.mock.calls.length === 1)).toBe(true)
  })
})

describe('count-up timing', () => {
  it('eases from 0 to 1, fast first and never backwards', async () => {
    const { claimCountEase } = await load()

    expect(claimCountEase(0)).toBe(0)
    expect(claimCountEase(1)).toBe(1)
    expect(claimCountEase(0.5)).toBeGreaterThan(0.5)
    for (let p = 0; p < 1; p += 0.1) {
      expect(claimCountEase(p + 0.1)).toBeGreaterThan(claimCountEase(p))
    }
  })

  it('counts from just after the lid opens until the resolving chord', async () => {
    const { claimCountWindow } = await load()

    const { start, end } = claimCountWindow(5)

    // Lid opens at frame 56 of 300; the chord takes the last 0.64s.
    expect(start).toBeCloseTo((56 / 300) * 5 + 0.06)
    expect(end).toBeCloseTo(5 - 0.64 - 0.1)
  })

  it('still leaves the counter a visible window on a very short animation', async () => {
    const { claimCountWindow } = await load()

    const { start, end } = claimCountWindow(0.1)

    expect(start).toBeGreaterThan(0)
    expect(end - start).toBeGreaterThanOrEqual(0.3)
  })
})
