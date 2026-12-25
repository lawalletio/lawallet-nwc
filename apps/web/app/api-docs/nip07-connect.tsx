'use client'

import { useEffect, useRef, useState } from 'react'
import type { NostrSigner } from '@nostrify/nostrify'
import { CircleAlert, Loader2, Plug } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { createBrowserSigner } from '@/lib/client/nostr-signer'
import { createNip98Token } from '@/lib/nip98-client'

export interface Nip07Connection {
  signer: NostrSigner
  pubkey: string
  /** JWT minted via NIP-98 against the currently-selected API server. */
  jwt: string
  /** Server URL the JWT was minted against, for invalidation when the server changes. */
  jwtServerUrl: string
}

interface Props {
  /** Current API server (chosen in the ServerSelector). The JWT is minted against this. */
  serverUrl: string
  connection: Nip07Connection | null
  onChange: (next: Nip07Connection | null) => void
}

export function Nip07Connect({ serverUrl, connection, onChange }: Props) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // The page mounts one instance per server, so leaving a server stops its
  // sign-in: nothing more is signed or sent, and a late answer is dropped.
  const signInRef = useRef<AbortController | null>(null)
  useEffect(() => () => signInRef.current?.abort(), [])

  async function connect() {
    if (!serverUrl) return
    setError(null)
    setBusy(true)
    const { signal } = (signInRef.current = new AbortController())
    try {
      const signer = createBrowserSigner()
      const pubkey = await signer.getPublicKey()
      signal.throwIfAborted()
      const jwt = await mintJwt(serverUrl, signer, signal)
      signal.throwIfAborted()
      onChange({ signer, pubkey, jwt, jwtServerUrl: serverUrl })
    } catch (e) {
      if (signal.aborted) return
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  function disconnect() {
    setError(null)
    onChange(null)
  }

  return (
    <div className="relative flex w-full items-center gap-2 min-[1001px]:w-auto">
      {connection ? (
        <>
          <Badge
            variant="success"
            className="h-[34px] max-w-[220px] px-3.5 font-mono"
            title={`Connected as ${connection.pubkey}`}
          >
            <span
              aria-hidden
              className="size-[7px] shrink-0 rounded-full bg-current"
            />
            <span className="truncate">
              {connection.pubkey.slice(0, 8)}…{connection.pubkey.slice(-4)}
            </span>
          </Badge>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={disconnect}
            className="relative text-muted-foreground before:absolute before:-inset-y-[5px] before:inset-x-0 hover:text-foreground"
            aria-label="Disconnect Nostr extension"
            title="Disconnect"
          >
            Disconnect
          </Button>
        </>
      ) : (
        <Button
          type="button"
          variant="secondary"
          className="flex-1 min-[1001px]:flex-none"
          onClick={connect}
          disabled={busy || !serverUrl}
          title="Connect a Nostr browser extension (NIP-07) to auto-sign NIP-98 and mint a JWT"
        >
          {busy ? <Loader2 className="animate-spin" /> : <Plug />}
          {busy ? 'Connecting…' : 'Connect with extension (NIP-07)'}
        </Button>
      )}
      {error && (
        <span
          role="alert"
          className="absolute right-0 top-full z-10 mt-2 flex w-max max-w-[min(420px,calc(100vw-32px))] animate-drop items-start gap-2 rounded-xl px-3.5 py-2.5 text-xs text-danger lw-float"
        >
          <CircleAlert className="mt-px size-3.5 shrink-0" />
          <span className="min-w-0 break-words">{error}</span>
        </span>
      )}
    </div>
  )
}

async function mintJwt(
  serverUrl: string,
  signer: NostrSigner,
  signal: AbortSignal
): Promise<string> {
  const url = `${serverUrl.replace(/\/$/, '')}/api/jwt`
  const body = JSON.stringify({ expiresIn: '24h' })
  const authHeader = await createNip98Token(
    url,
    { method: 'POST', body },
    signer
  )
  signal.throwIfAborted()
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: authHeader, 'Content-Type': 'application/json' },
    body
  })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`/api/jwt returned ${res.status}: ${text.slice(0, 200)}`)
  }
  const data = (await res.json()) as { token?: string }
  if (!data.token) throw new Error('JWT response missing `token`')
  return data.token
}
