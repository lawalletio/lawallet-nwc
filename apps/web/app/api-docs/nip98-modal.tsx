'use client'

import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { NostrSigner } from '@nostrify/nostrify'
import {
  CircleAlert,
  Copy,
  Loader2,
  PenLine,
  Plug,
  Send,
  X
} from 'lucide-react'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { createBrowserSigner } from '@/lib/client/nostr-signer'
import { createNip98Token } from '@/lib/nip98-client'
import { copyText } from '@/components/ui/copy-text'

export interface Nip98ModalProps {
  method: string
  path: string
  /** The API server the request is signed for and sent to. */
  serverUrl: string
  defaultBody?: string
  onClose: () => void
}

interface SendResult {
  status: number
  statusText: string
  body: string
}

export function Nip98Modal({
  method,
  path,
  serverUrl,
  defaultBody,
  onClose
}: Nip98ModalProps) {
  const [signer, setSigner] = useState<NostrSigner | null>(null)
  const [pubkey, setPubkey] = useState<string | null>(null)
  const [body, setBody] = useState(defaultBody ?? '')
  // A signed header is good for one request with the body it was signed for.
  const [signed, setSigned] = useState<{
    header: string
    body: string
  } | null>(null)
  const authHeader = signed?.body === body ? signed.header : null
  const [response, setResponse] = useState<SendResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<'connect' | 'sign' | 'send' | null>(null)
  const dialogRef = useRef<HTMLDivElement>(null)

  // Signed and called: always the same URL.
  const url = `${serverUrl.replace(/\/$/, '')}${path}`
  const bodyRequired =
    method !== 'GET' && method !== 'DELETE' && method !== 'HEAD'

  // Auto-connect on mount: if a NIP-07 extension is present the user almost
  // certainly opened this modal to sign, so save them a click.
  useEffect(() => {
    if (typeof window === 'undefined' || !(window as { nostr?: unknown }).nostr)
      return
    void connect()
  }, [])

  // Esc to close
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  async function connect() {
    setError(null)
    setBusy('connect')
    try {
      const s = createBrowserSigner()
      const pk = await s.getPublicKey()
      setSigner(s)
      setPubkey(pk)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(null)
    }
  }

  async function sign() {
    setError(null)
    setResponse(null)
    if (!signer) {
      setError('Connect to a Nostr browser extension first.')
      return
    }
    setBusy('sign')
    try {
      const init: RequestInit = { method }
      if (bodyRequired && body.trim()) init.body = body
      setSigned({ header: await createNip98Token(url, init, signer), body })
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(null)
    }
  }

  async function send() {
    setError(null)
    setResponse(null)
    if (!authHeader) {
      setError('Sign the request first.')
      return
    }
    setBusy('send')
    try {
      const init: RequestInit = {
        method,
        headers: {
          Authorization: authHeader,
          'Content-Type': 'application/json'
        }
      }
      if (bodyRequired && body.trim()) init.body = body
      const res = await fetch(url, init)
      setSigned(null)
      const text = await res.text()
      setResponse({
        status: res.status,
        statusText: res.statusText,
        body: tryFormatJson(text)
      })
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(null)
    }
  }

  async function copy() {
    if (!authHeader) return
    await copyText(authHeader)
  }

  // The kit's dialog, hand-rolled (portal + scrim) because it opens from a
  // button injected into Scalar's DOM, outside React's tree.
  const modal = (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="nip98-modal-title"
      onClick={onClose}
      className="fixed inset-0 z-[9999] flex animate-fade items-start justify-center overflow-y-auto px-4 py-[5vh] lw-scrim"
    >
      <div
        ref={dialogRef}
        onClick={e => e.stopPropagation()}
        className="relative grid w-full max-w-[560px] animate-pop gap-6 rounded-3xl p-[26px] text-sm text-foreground lw-dialog"
      >
        <header className="grid gap-2 pr-10">
          <span className="lw-label lw-label-slashes">NIP-98</span>
          <h2
            id="nip98-modal-title"
            className="text-2xl font-extrabold leading-tight tracking-[-0.03em]"
          >
            Sign with NIP-07
          </h2>
          <p className="text-sm text-muted-foreground">
            Build a NIP-98 signed request using your browser&apos;s Nostr
            extension.
          </p>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="Close"
            onClick={onClose}
            className="absolute right-3.5 top-3.5 text-muted-foreground before:absolute before:-inset-[5px] hover:text-foreground"
          >
            <X />
          </Button>
        </header>

        <div className="lw-inset grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-4 gap-y-2.5 rounded-2xl p-4">
          <LabelText>Method</LabelText>
          <code className="w-fit rounded-pill bg-white/8 px-2.5 py-1 font-mono text-xs font-semibold text-tone-light">
            {method}
          </code>
          <LabelText>Server</LabelText>
          <code className="min-w-0 break-all font-mono text-[13px]">
            {serverUrl}
          </code>
          <LabelText>Path</LabelText>
          <code className="min-w-0 break-all font-mono text-[13px]">
            {path}
          </code>
        </div>

        <div className="grid gap-2.5">
          <LabelText>Connection</LabelText>
          <div className="flex items-center gap-3">
            {signer && pubkey ? (
              <Badge variant="success" className="h-[34px] px-3.5">
                <span
                  aria-hidden
                  className="size-[7px] shrink-0 rounded-full bg-current"
                />
                <span>
                  Connected as{' '}
                  <code className="font-mono">
                    {pubkey.slice(0, 8)}…{pubkey.slice(-8)}
                  </code>
                </span>
              </Badge>
            ) : (
              <Button
                type="button"
                variant="outline"
                onClick={connect}
                disabled={busy !== null}
              >
                {busy === 'connect' ? (
                  <Loader2 className="animate-spin" />
                ) : (
                  <Plug />
                )}
                {busy === 'connect'
                  ? 'Connecting…'
                  : 'Connect browser extension'}
              </Button>
            )}
          </div>
        </div>

        {bodyRequired && (
          <div className="grid gap-2.5">
            <LabelText>Body (JSON, optional)</LabelText>
            <Textarea
              value={body}
              onChange={e => setBody(e.target.value)}
              rows={4}
              spellCheck={false}
              className={MONO_AREA}
            />
          </div>
        )}

        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            onClick={sign}
            disabled={!signer || busy !== null}
          >
            {busy === 'sign' ? (
              <Loader2 className="animate-spin" />
            ) : (
              <PenLine />
            )}
            {busy === 'sign' ? 'Signing…' : 'Sign'}
          </Button>
          <Button
            type="button"
            variant="secondary"
            onClick={send}
            disabled={!authHeader || busy !== null}
          >
            {busy === 'send' ? <Loader2 className="animate-spin" /> : <Send />}
            {busy === 'send' ? 'Sending…' : 'Send request'}
          </Button>
          <Button
            type="button"
            variant="ghost"
            onClick={copy}
            disabled={!authHeader}
          >
            <Copy />
            Copy header
          </Button>
        </div>

        {authHeader && (
          <div className="grid animate-fade gap-2.5">
            <LabelText>Authorization header</LabelText>
            <Textarea
              readOnly
              value={authHeader}
              rows={3}
              className={MONO_AREA}
            />
          </div>
        )}

        {response && (
          <div className="grid animate-fade gap-2.5">
            <LabelText>
              Response —{' '}
              <span
                className={
                  response.status < 400 ? 'text-success' : 'text-danger'
                }
              >
                {response.status} {response.statusText}
              </span>
            </LabelText>
            <Textarea
              readOnly
              value={response.body}
              rows={8}
              className={MONO_AREA}
            />
          </div>
        )}

        {error && (
          <Alert variant="destructive" className="animate-field-in">
            <CircleAlert className="size-4" />
            <AlertDescription className="break-words text-foreground">
              {error}
            </AlertDescription>
          </Alert>
        )}
      </div>
    </div>
  )

  if (typeof document === 'undefined') return null
  return createPortal(modal, document.body)
}

const MONO_AREA = 'min-h-0 resize-y font-mono text-xs'

// A mono eyebrow in the quiet text colour: the tone is kept for the title's.
function LabelText({ children }: { children: React.ReactNode }) {
  return (
    <label className="block text-muted-foreground lw-label">{children}</label>
  )
}

function tryFormatJson(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2)
  } catch {
    return text
  }
}
