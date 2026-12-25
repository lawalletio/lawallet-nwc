import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { getInfo, getNwcClient, closeNwcClient } = vi.hoisted(() => ({
  getInfo: vi.fn(),
  getNwcClient: vi.fn(),
  closeNwcClient: vi.fn()
}))

vi.mock('@/lib/client/nwc/nwc-client', () => ({
  getNwcClient,
  closeNwcClient
}))

import {
  deriveNwcCapabilities,
  probeNwcCapabilities
} from '@/lib/client/nwc/probe-capabilities'

const NWC = 'nostr+walletconnect://abc'
const never = () => new Promise<never>(() => {})

beforeEach(() => {
  vi.useFakeTimers()
  getInfo.mockReset()
  getNwcClient.mockReset()
  closeNwcClient.mockReset()
  getNwcClient.mockResolvedValue({ getInfo })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('probeNwcCapabilities', () => {
  it('gives up after 8 seconds when the wallet never answers, and closes the connection', async () => {
    getInfo.mockImplementation(never)
    const probe = probeNwcCapabilities(NWC)
    const settled = vi.fn()
    probe.catch(settled)

    await vi.advanceTimersByTimeAsync(7_999)
    expect(settled).not.toHaveBeenCalled()
    expect(closeNwcClient).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)
    await expect(probe).rejects.toMatchObject({ name: 'TimeoutError' })
    expect(closeNwcClient).toHaveBeenCalledExactlyOnceWith(NWC)
  })

  it('honours a shorter timeout', async () => {
    getInfo.mockImplementation(never)
    const probe = probeNwcCapabilities(NWC, { timeoutMs: 50 })
    const settled = vi.fn()
    probe.catch(settled)

    await vi.advanceTimersByTimeAsync(50)

    expect(settled).toHaveBeenCalledOnce()
  })

  it('stops as soon as the caller aborts, with the abort reason, and closes the connection', async () => {
    getInfo.mockImplementation(never)
    const controller = new AbortController()
    const probe = probeNwcCapabilities(NWC, { signal: controller.signal })
    const settled = vi.fn()
    probe.catch(settled)
    await vi.advanceTimersByTimeAsync(10)

    const reason = new Error('user kept typing')
    controller.abort(reason)

    await expect(probe).rejects.toBe(reason)
    expect(closeNwcClient).toHaveBeenCalledExactlyOnceWith(NWC)
    // The timeout was cancelled with it.
    expect(vi.getTimerCount()).toBe(0)
  })

  it('reports an abort without a reason as an AbortError', async () => {
    getInfo.mockImplementation(never)
    const signal = new EventTarget() as AbortSignal
    const probe = probeNwcCapabilities(NWC, { signal })
    probe.catch(() => {})
    await vi.advanceTimersByTimeAsync(0)

    signal.dispatchEvent(new Event('abort'))

    await expect(probe).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('answers with the capabilities and leaves no timer behind when the wallet replies in time', async () => {
    getInfo.mockResolvedValue({ alias: '', methods: ['pay_invoice'] })
    const controller = new AbortController()

    const caps = await probeNwcCapabilities(NWC, { signal: controller.signal })
    controller.abort()

    expect(caps).toMatchObject({ canSend: true, canReceive: false })
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('deriveNwcCapabilities', () => {
  it('treats an empty or non-text alias as no name', () => {
    expect(deriveNwcCapabilities({ alias: '' }).alias).toBeNull()
    expect(deriveNwcCapabilities({ alias: 42 }).alias).toBeNull()
  })
})
