import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { checkVerifyOnce, pollVerifyUrl } from '@/lib/client/lnurl'
import { stubFetch } from '@/tests/helpers/stub-fetch'

const VERIFY = 'https://example.com/lnurl/verify/abc'

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status })
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('pollVerifyUrl', () => {
  it('resolves on the first check when the invoice is already settled, and stops polling', async () => {
    const fetchMock = stubFetch(async () =>
      json({ settled: true, preimage: 'aa', pr: 'lnbc1' })
    )

    const result = await pollVerifyUrl(VERIFY)
    await vi.advanceTimersByTimeAsync(600_000)

    expect(result).toEqual({ settled: true, preimage: 'aa', pr: 'lnbc1' })
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(VERIFY)
  })

  it('keeps waiting through unpaid, HTTP error, unreadable and network-error answers until the invoice settles', async () => {
    const answers: Array<() => Promise<Response>> = [
      async () => json({ settled: false }),
      async () => json({ status: 'ERROR' }, 500),
      async () => new Response('<html>gateway</html>'),
      async () => {
        throw new TypeError('Failed to fetch')
      },
      async () => json({ settled: true, preimage: 'bb' })
    ]
    const fetchMock = stubFetch(() => answers.shift()!())
    const settled = vi.fn()
    const poll = pollVerifyUrl(VERIFY, { interval: 1000 })
    poll.then(settled)

    await vi.advanceTimersByTimeAsync(3000)
    expect(settled).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1000)
    expect(settled).toHaveBeenCalledWith({ settled: true, preimage: 'bb' })
    expect(fetchMock).toHaveBeenCalledTimes(5)
  })

  it('gives up with a timeout error after the deadline and stops polling', async () => {
    const fetchMock = stubFetch(async () => json({ settled: false }))
    const poll = pollVerifyUrl(VERIFY, { interval: 1000, timeout: 5000 })
    const failed = expect(poll).rejects.toThrow(
      'Payment verification timed out'
    )

    await vi.advanceTimersByTimeAsync(5000)
    await failed
    const calls = fetchMock.mock.calls.length
    await vi.advanceTimersByTimeAsync(60_000)

    expect(fetchMock).toHaveBeenCalledTimes(calls)
  })

  it('uses a 3 second interval and a 5 minute deadline by default', async () => {
    const fetchMock = stubFetch(async () => json({ settled: false }))
    const failed = vi.fn()
    pollVerifyUrl(VERIFY).catch(failed)

    await vi.advanceTimersByTimeAsync(299_999)
    expect(failed).not.toHaveBeenCalled()
    // One immediate check, then one every 3s: 99 fit in 299.999s.
    expect(fetchMock).toHaveBeenCalledTimes(100)

    await vi.advanceTimersByTimeAsync(1)
    expect(failed).toHaveBeenCalledOnce()
  })

  it('makes no request when the signal is already aborted', async () => {
    const fetchMock = stubFetch(async () => json({ settled: true }))
    const controller = new AbortController()
    controller.abort()

    await expect(
      pollVerifyUrl(VERIFY, { signal: controller.signal })
    ).rejects.toThrow('Polling aborted')
    await vi.advanceTimersByTimeAsync(10_000)

    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('stops polling when the caller aborts (screen closed)', async () => {
    const fetchMock = stubFetch(async () => json({ settled: false }))
    const controller = new AbortController()
    const poll = pollVerifyUrl(VERIFY, {
      interval: 1000,
      signal: controller.signal
    })
    const failed = expect(poll).rejects.toThrow('Polling aborted')
    await vi.advanceTimersByTimeAsync(2000)

    controller.abort()
    await failed
    const calls = fetchMock.mock.calls.length
    await vi.advanceTimersByTimeAsync(600_000)

    expect(fetchMock).toHaveBeenCalledTimes(calls)
  })
})

describe('checkVerifyOnce', () => {
  it('returns an unpaid answer as unpaid rather than failing', async () => {
    stubFetch(async () => json({ settled: false }))
    await expect(checkVerifyOnce(VERIFY)).resolves.toEqual({ settled: false })
  })

  it('returns the preimage once the invoice is settled', async () => {
    stubFetch(async () => json({ settled: true, preimage: 'cc' }))
    await expect(checkVerifyOnce(VERIFY)).resolves.toEqual({
      settled: true,
      preimage: 'cc'
    })
  })

  it('fails with the HTTP status when the verifier errors, so "could not check" is not read as "unpaid"', async () => {
    stubFetch(async () => json({ settled: false }, 503))
    await expect(checkVerifyOnce(VERIFY)).rejects.toThrow(
      'Verify request failed (503)'
    )
  })

  it('fails when the verifier cannot be reached', async () => {
    stubFetch(async () => {
      throw new TypeError('Failed to fetch')
    })
    await expect(checkVerifyOnce(VERIFY)).rejects.toThrow('Failed to fetch')
  })
})
