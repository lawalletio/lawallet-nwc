'use client'

import { useEffect, useRef, useState } from 'react'
import { Check, ChevronDown, CircleAlert, Plus, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'

export interface ServerOption {
  /** Stable identity used for storage / lookup. */
  id: string
  /** Short label shown in the dropdown. */
  label: string
  /** Full URL Scalar should call. */
  url: string
  /** Built-in (locked) options can't be deleted from the UI. */
  builtIn?: boolean
}

const STORAGE_KEY = 'lawallet-nwc.api-docs.server-selection'
const CUSTOM_KEY = 'lawallet-nwc.api-docs.custom-servers'

// Built-in (locked) servers beyond the docs host. The docs site's own origin
// is added separately as the "Public Beta" option in `localOption`.
const DEFAULTS: ServerOption[] = []

interface Props {
  /** The default server: this docs site, or the one the operator pinned. */
  localUrl: string
  /** Currently selected URL. */
  value: string
  /** Called whenever the user picks a different server. */
  onChange: (url: string) => void
}

interface CustomServer {
  id: string
  label: string
  url: string
}

function loadCustomServers(): CustomServer[] {
  if (typeof window === 'undefined') return []
  try {
    const raw = window.localStorage.getItem(CUSTOM_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (e): e is CustomServer =>
        e &&
        typeof e.id === 'string' &&
        typeof e.label === 'string' &&
        typeof e.url === 'string' &&
        isServerUrl(e.url)
    )
  } catch {
    return []
  }
}

function saveCustomServers(list: CustomServer[]) {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(CUSTOM_KEY, JSON.stringify(list))
  } catch {
    /* ignore quota errors */
  }
}

/** An http(s) URL that carries no username or password. */
function isServerUrl(value: string): boolean {
  try {
    const u = new URL(value)
    return (
      (u.protocol === 'http:' || u.protocol === 'https:') &&
      !u.username &&
      !u.password
    )
  } catch {
    return false
  }
}

export function ServerSelector({ localUrl, value, onChange }: Props) {
  const [open, setOpen] = useState(false)
  const [customs, setCustoms] = useState<CustomServer[]>([])
  const [adding, setAdding] = useState(false)
  const [draftLabel, setDraftLabel] = useState('')
  const [draftUrl, setDraftUrl] = useState('')
  const [error, setError] = useState<string | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    setCustoms(loadCustomServers())
  }, [])

  // Close on outside click / Esc.
  useEffect(() => {
    if (!open) return
    function onDoc(e: MouseEvent) {
      if (rootRef.current && !rootRef.current.contains(e.target as Node))
        setOpen(false)
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDoc)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDoc)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  const localOption: ServerOption = {
    id: 'local',
    label: 'Public beta',
    url: localUrl,
    builtIn: true
  }
  const allOptions: ServerOption[] = [
    localOption,
    ...DEFAULTS,
    ...customs.map(c => ({ id: c.id, label: c.label, url: c.url }))
  ]

  function pick(url: string) {
    onChange(url)
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.setItem(STORAGE_KEY, url)
      } catch {
        /* ignore */
      }
    }
    setOpen(false)
  }

  function addCustom() {
    setError(null)
    const url = draftUrl.trim()
    const label = draftLabel.trim() || url
    if (!isServerUrl(url)) {
      setError('Enter a valid http(s) URL, without a username or password.')
      return
    }
    if (allOptions.some(o => o.url === url)) {
      setError('That server is already in the list.')
      return
    }
    const entry: CustomServer = {
      id: `custom-${Date.now()}`,
      label,
      url
    }
    const next = [...customs, entry]
    setCustoms(next)
    saveCustomServers(next)
    setDraftLabel('')
    setDraftUrl('')
    setAdding(false)
    pick(url)
  }

  function removeCustom(id: string) {
    const next = customs.filter(c => c.id !== id)
    setCustoms(next)
    saveCustomServers(next)
  }

  const current =
    allOptions.find(o => o.url === value) ??
    ({ id: 'unknown', label: value, url: value } as ServerOption)

  return (
    <div
      ref={rootRef}
      className="flex w-full min-w-0 items-center gap-3 text-sm text-foreground min-[1001px]:w-auto"
    >
      <span className="shrink-0 lw-label lw-label-slashes">API server</span>

      <div className="relative min-w-0 flex-1 min-[1001px]:flex-none">
        <button
          type="button"
          onClick={() => setOpen(o => !o)}
          aria-haspopup="listbox"
          aria-expanded={open}
          className="flex h-11 w-full min-w-0 items-center gap-2 rounded-xl pl-4 pr-3 font-mono text-[13px] lw-field min-[1001px]:max-w-[360px]"
          title={current.url}
        >
          <span className="min-w-0 flex-1 truncate text-left">
            {current.url}
          </span>
          <ChevronDown
            aria-hidden
            className={cn(
              'size-4 shrink-0 text-subtle transition-transform',
              open && 'rotate-180'
            )}
          />
        </button>

        {open && (
          <div
            role="listbox"
            className="absolute right-0 top-full z-10 mt-2 max-h-[60vh] w-[min(420px,calc(100vw-32px))] origin-top animate-pop min-[1001px]:left-0 min-[1001px]:right-auto overflow-y-auto rounded-2xl p-1.5 lw-float"
          >
            {allOptions.map(opt => {
              const selected = opt.url === value
              return (
                <div key={opt.id} className="flex items-center gap-1">
                  <button
                    type="button"
                    role="option"
                    aria-selected={selected}
                    onClick={() => pick(opt.url)}
                    className={cn(
                      'flex min-h-11 min-w-0 flex-1 items-center gap-3 rounded-lg px-3 py-2 text-left transition-colors',
                      selected ? 'lw-tint' : 'hover:bg-white/8'
                    )}
                  >
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="truncate text-[13px] font-semibold">
                        {opt.label}
                      </span>
                      <span className="truncate font-mono text-xs text-muted-foreground">
                        {opt.url}
                      </span>
                    </span>
                    {selected && (
                      <Check
                        aria-hidden
                        className="size-4 shrink-0 text-tone-light"
                      />
                    )}
                  </button>
                  {!opt.builtIn && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      onClick={() => removeCustom(opt.id)}
                      title="Remove this custom server"
                      aria-label={`Remove ${opt.label}`}
                      className="relative shrink-0 text-muted-foreground before:absolute before:-inset-[5px] hover:text-foreground"
                    >
                      <X />
                    </Button>
                  )}
                </div>
              )
            })}

            <div className="my-1.5 border-t lw-hairline" />

            {!adding ? (
              <button
                type="button"
                onClick={() => {
                  setError(null)
                  setAdding(true)
                }}
                className="flex min-h-11 w-full items-center gap-2 rounded-lg px-3 text-left text-[13px] font-semibold text-tone-light transition-colors hover:bg-white/8"
              >
                <Plus aria-hidden className="size-4 shrink-0" />
                Add custom server…
              </button>
            ) : (
              <div className="grid gap-2 p-1.5">
                <Input
                  autoFocus
                  type="text"
                  value={draftLabel}
                  onChange={e => setDraftLabel(e.target.value)}
                  placeholder="Label (optional)"
                  className="h-11 text-sm"
                />
                <Input
                  type="url"
                  value={draftUrl}
                  onChange={e => setDraftUrl(e.target.value)}
                  placeholder="https://api.example.com"
                  aria-invalid={error ? true : undefined}
                  className="h-11 font-mono text-[13px]"
                  onKeyDown={e => {
                    if (e.key === 'Enter') addCustom()
                  }}
                />
                {error && (
                  <div className="flex animate-field-in items-center gap-1.5 px-1 text-xs text-danger">
                    <CircleAlert aria-hidden className="size-3.5 shrink-0" />
                    {error}
                  </div>
                )}
                <div className="mt-1 flex justify-end gap-2">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      setAdding(false)
                      setError(null)
                      setDraftLabel('')
                      setDraftUrl('')
                    }}
                  >
                    Cancel
                  </Button>
                  <Button type="button" size="sm" onClick={addCustom}>
                    Save and select
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

/**
 * Look up the user's last picked server URL from localStorage. Returns null
 * if none / SSR / not a usable server URL.
 */
export function loadStoredServer(): string | null {
  if (typeof window === 'undefined') return null
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY)
    return stored && isServerUrl(stored) ? stored : null
  } catch {
    return null
  }
}
