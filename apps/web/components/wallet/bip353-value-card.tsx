'use client'

import React, { useState } from 'react'
import { Copy } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'

interface Props {
  /** Field id prefix, e.g. `sp` or `bolt12`. */
  id: string
  username: string
  domain: string
  /** Stored value, or null. */
  current: string | null
  /** Server can publish this instruction right now. */
  enabled: boolean
  isOwner: boolean
  /** One line under the card explaining what paying `₿user@domain` does. */
  intro: string
  inputLabel: string
  placeholder: string
  /** Shown instead of the form when the operator hasn't turned it on. */
  unavailable: string
  saving: boolean
  /** Persists `next` (null removes). Rejects with a user-facing message. */
  onSave: (next: string | null) => Promise<unknown>
  savedMessage: string
  removedMessage: string
}

/**
 * One BIP-353 payment instruction (silent payment `sp=` or BOLT12 `lno=`)
 * attached to a lightning address. Saving rewrites the address's
 * `<user>.user._bitcoin-payment.<domain>` TXT record, so wallets resolving
 * `₿user@domain` find it.
 */
export function Bip353ValueCard({
  id,
  username,
  domain,
  current,
  enabled,
  isOwner,
  intro,
  inputLabel,
  placeholder,
  unavailable,
  saving,
  onSave,
  savedMessage,
  removedMessage
}: Props) {
  // The parent keys this card on `current`, so a saved change remounts it.
  const [value, setValue] = useState(current ?? '')

  if (!enabled && !current) {
    return (
      <div className="rounded-xl border border-dashed border-border px-5 py-4 text-sm text-muted-foreground">
        {unavailable}
      </div>
    )
  }

  const bip353 = `₿${username}@${domain}`
  const trimmed = value.trim()
  const dirty = trimmed !== (current ?? '')
  const editable = isOwner && enabled

  async function save(next: string | null) {
    try {
      await onSave(next)
      toast.success(next ? savedMessage : removedMessage)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save')
    }
  }

  return (
    <Card className="rounded-xl">
      <CardContent className="flex flex-col gap-4 p-5">
        <p className="text-xs text-muted-foreground">
          {intro} <span className="font-mono text-foreground">{bip353}</span>.
        </p>
        {current && (
          <div className="flex items-center gap-2">
            <span className="font-mono text-sm break-all">{bip353}</span>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label="Copy BIP-353 address"
              onClick={() => {
                navigator.clipboard?.writeText(bip353)
                toast.success('Copied')
              }}
            >
              <Copy className="size-4" />
            </Button>
          </div>
        )}
        {editable ? (
          <form
            className="flex flex-col gap-2"
            onSubmit={e => {
              e.preventDefault()
              if (trimmed && dirty) void save(trimmed)
            }}
          >
            <Label htmlFor={`${id}-value`}>{inputLabel}</Label>
            <Input
              id={`${id}-value`}
              value={value}
              onChange={e => setValue(e.target.value)}
              placeholder={placeholder}
              autoComplete="off"
              spellCheck={false}
              className="font-mono"
              disabled={saving}
            />
            <div className="flex gap-2">
              <Button
                type="submit"
                size="sm"
                disabled={!trimmed || !dirty || saving}
              >
                {current ? 'Update' : 'Publish'}
              </Button>
              {current && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={saving}
                  onClick={() => void save(null)}
                >
                  Remove
                </Button>
              )}
            </div>
          </form>
        ) : (
          current && (
            <p className="font-mono text-xs break-all text-muted-foreground">
              {current}
            </p>
          )
        )}
      </CardContent>
    </Card>
  )
}
