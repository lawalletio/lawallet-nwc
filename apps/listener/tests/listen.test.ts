import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Logger } from 'pino'
import type { ListenerEnv } from '../src/env'

const pgMock = vi.hoisted(() => ({
  clients: [] as Array<{
    config: Record<string, unknown>
    connect: ReturnType<typeof vi.fn>
    query: ReturnType<typeof vi.fn>
    end: ReturnType<typeof vi.fn>
  }>,
  pools: [] as Array<Record<string, unknown>>
}))

vi.mock('pg', async () => {
  const { EventEmitter } = await import('node:events')
  class Client extends EventEmitter {
    connect = vi.fn().mockResolvedValue(undefined)
    query = vi.fn().mockResolvedValue({ rows: [] })
    end = vi.fn().mockResolvedValue(undefined)
    constructor(public config: Record<string, unknown>) {
      super()
      pgMock.clients.push(this)
    }
  }
  class Pool extends EventEmitter {
    constructor(config: Record<string, unknown>) {
      super()
      pgMock.pools.push(config)
    }
  }
  return { default: { Client, Pool } }
})

import {
  createPgPool,
  LISTEN_HEARTBEAT_INTERVAL_MS,
  startWalletChangeListener
} from '../src/db'

const env = { DATABASE_URL: 'postgresql://db.internal/lawallet' } as ListenerEnv
const logMock = () =>
  ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn()
  }) as unknown as Logger

describe('Postgres connections', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    pgMock.clients.length = 0
    pgMock.pools.length = 0
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('opens the pool with TCP keepalive and a query timeout', () => {
    createPgPool(env, logMock())

    expect(pgMock.pools[0]).toMatchObject({
      keepAlive: true,
      query_timeout: expect.any(Number),
      connectionTimeoutMillis: expect.any(Number)
    })
  })

  it('opens the LISTEN client with TCP keepalive and a query timeout', async () => {
    const listener = startWalletChangeListener({
      env,
      log: logMock(),
      onChange: vi.fn()
    })
    await vi.advanceTimersByTimeAsync(0)

    expect(pgMock.clients[0].config).toMatchObject({
      keepAlive: true,
      query_timeout: expect.any(Number)
    })
    await listener.stop()
  })

  it('replaces a LISTEN connection that stops answering its heartbeat', async () => {
    const onChange = vi.fn()
    const listener = startWalletChangeListener({
      env,
      log: logMock(),
      onChange
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(onChange).toHaveBeenCalledTimes(1)

    // A healthy beat changes nothing.
    await vi.advanceTimersByTimeAsync(LISTEN_HEARTBEAT_INTERVAL_MS)
    expect(pgMock.clients).toHaveLength(1)
    expect(pgMock.clients[0].query).toHaveBeenLastCalledWith('SELECT 1')

    // The socket still looks open, but the server no longer answers.
    pgMock.clients[0].query.mockRejectedValue(new Error('Query read timeout'))
    await vi.advanceTimersByTimeAsync(LISTEN_HEARTBEAT_INTERVAL_MS)
    expect(pgMock.clients[0].end).toHaveBeenCalled()

    // Reconnect, LISTEN again and reconcile for whatever was missed.
    await vi.advanceTimersByTimeAsync(1000)
    expect(pgMock.clients).toHaveLength(2)
    expect(pgMock.clients[1].query).toHaveBeenCalledWith(
      expect.stringContaining('LISTEN')
    )
    expect(onChange).toHaveBeenCalledTimes(2)
    expect(onChange).toHaveBeenLastCalledWith(null)

    // The replaced connection's heartbeat is gone with it.
    const beats = pgMock.clients[0].query.mock.calls.length
    await vi.advanceTimersByTimeAsync(LISTEN_HEARTBEAT_INTERVAL_MS)
    expect(pgMock.clients[0].query.mock.calls.length).toBe(beats)

    await listener.stop()
  })

  it('reports every answered heartbeat, and none that failed', async () => {
    const onHeartbeat = vi.fn()
    const listener = startWalletChangeListener({
      env,
      log: logMock(),
      onChange: vi.fn(),
      onHeartbeat
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(onHeartbeat).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(LISTEN_HEARTBEAT_INTERVAL_MS * 2)
    expect(onHeartbeat).toHaveBeenCalledTimes(2)

    pgMock.clients[0].query.mockRejectedValue(new Error('Query read timeout'))
    await vi.advanceTimersByTimeAsync(LISTEN_HEARTBEAT_INTERVAL_MS)
    expect(onHeartbeat).toHaveBeenCalledTimes(2)

    await listener.stop()
  })

  it('stops the heartbeat on shutdown', async () => {
    const listener = startWalletChangeListener({
      env,
      log: logMock(),
      onChange: vi.fn()
    })
    await vi.advanceTimersByTimeAsync(0)
    await listener.stop()

    const calls = pgMock.clients[0].query.mock.calls.length
    await vi.advanceTimersByTimeAsync(LISTEN_HEARTBEAT_INTERVAL_MS * 2)
    expect(pgMock.clients[0].query.mock.calls.length).toBe(calls)
    expect(pgMock.clients).toHaveLength(1)
  })
})
