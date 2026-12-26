import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Logger } from 'pino'
import { REMOTE_WALLET_CHANGED_CHANNEL } from '@lawallet-nwc/shared'
import type { ListenerEnv } from '../src/env'

const pgMock = vi.hoisted(() => ({
  clients: [] as Array<{
    config: Record<string, unknown>
    connect: ReturnType<typeof vi.fn>
    query: ReturnType<typeof vi.fn>
    end: ReturnType<typeof vi.fn>
    emit: (event: string, value: unknown) => boolean
  }>,
  pools: [] as Array<Record<string, unknown>>,
  /** Set to make the next connections fail. */
  connectError: null as Error | null
}))

vi.mock('pg', async () => {
  const { EventEmitter } = await import('node:events')
  class Client extends EventEmitter {
    connect = vi.fn(async () => {
      if (pgMock.connectError) throw pgMock.connectError
    })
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
    pgMock.connectError = null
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

  it('survives the loss of an idle pool connection', () => {
    const log = logMock()
    const pool = createPgPool(env, log)

    // Without a handler, an 'error' event throws and takes the process down.
    expect(() =>
      pool.emit('error', new Error('terminated'), {} as never)
    ).not.toThrow()
    expect(log.warn).toHaveBeenCalledWith(
      { err: expect.any(Error) },
      'pg.idle_client_error'
    )
  })

  describe('a notification', () => {
    async function listen() {
      const onChange = vi.fn()
      const listener = startWalletChangeListener({
        env,
        log: logMock(),
        onChange
      })
      await vi.advanceTimersByTimeAsync(0)
      onChange.mockClear()
      return { onChange, listener, client: pgMock.clients[0] }
    }

    it('names the wallet that changed', async () => {
      const { onChange, client, listener } = await listen()

      client.emit('notification', {
        channel: REMOTE_WALLET_CHANGED_CHANNEL,
        payload: JSON.stringify({ id: 'wallet-1', op: 'UPDATE' })
      })

      expect(onChange.mock.calls).toEqual([[{ id: 'wallet-1', op: 'UPDATE' }]])
      await listener.stop()
    })

    it.each([['not json'], ['{"op":"UPDATE"}'], [undefined]])(
      'that cannot be read (%s) reloads every wallet',
      async payload => {
        const { onChange, client, listener } = await listen()

        client.emit('notification', {
          channel: REMOTE_WALLET_CHANGED_CHANNEL,
          payload
        })

        expect(onChange.mock.calls).toEqual([[null]])
        await listener.stop()
      }
    )

    it('from another channel is ignored', async () => {
      const { onChange, client, listener } = await listen()

      client.emit('notification', { channel: 'other', payload: '{}' })

      expect(onChange).not.toHaveBeenCalled()
      await listener.stop()
    })
  })

  it('reconnects after a socket error', async () => {
    const onChange = vi.fn()
    const listener = startWalletChangeListener({
      env,
      log: logMock(),
      onChange
    })
    await vi.advanceTimersByTimeAsync(0)

    pgMock.clients[0].emit('error', new Error('ECONNRESET'))
    expect(pgMock.clients[0].end).toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1000)

    expect(pgMock.clients).toHaveLength(2)
    expect(onChange).toHaveBeenCalledTimes(2)
    await listener.stop()
  })

  it('waits longer after each failed connection, up to thirty seconds', async () => {
    pgMock.connectError = new Error('ECONNREFUSED')
    const listener = startWalletChangeListener({
      env,
      log: logMock(),
      onChange: vi.fn()
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(pgMock.clients).toHaveLength(1)

    let attempts = 1
    for (const seconds of [1, 2, 4, 8, 16, 30, 30]) {
      await vi.advanceTimersByTimeAsync(seconds * 1000 - 1)
      expect(pgMock.clients).toHaveLength(attempts)
      await vi.advanceTimersByTimeAsync(1)
      expect(pgMock.clients).toHaveLength(++attempts)
    }

    // One good connection starts the count again.
    pgMock.connectError = null
    await vi.advanceTimersByTimeAsync(30_000)
    pgMock.clients.at(-1)!.emit('error', new Error('ECONNRESET'))
    await vi.advanceTimersByTimeAsync(1000)
    expect(pgMock.clients).toHaveLength(attempts + 2)
    await listener.stop()
  })

  it('does not reconnect after a stop', async () => {
    pgMock.connectError = new Error('ECONNREFUSED')
    const listener = startWalletChangeListener({
      env,
      log: logMock(),
      onChange: vi.fn()
    })
    await vi.advanceTimersByTimeAsync(0)

    await listener.stop()
    await vi.advanceTimersByTimeAsync(60_000)

    expect(pgMock.clients).toHaveLength(1)
  })
})
