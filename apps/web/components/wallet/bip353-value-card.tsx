'use client'

import React, { useState } from 'react'
import { Copy } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { copyText } from '@/components/ui/copy-text'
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
  /** One line under the card explaining what paying the handle does. */
  intro: string
  /** What payers type; defaults to the BIP-353 `₿user@domain`. */
  handle?: string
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
 * One payment instruction attached to a lightning address: a BIP-353 one
 * (silent payment `sp=` or BOLT12 `lno=`, saved into the address's
 * `<user>.user._bitcoin-payment.<domain>` TXT record) or, with `handle`,
 * another way payers reach `user@domain` (the USDT settlement address).
 */
export function Bip353ValueCard({
  id,
  username,
  domain,
  current,
  enabled,
  isOwner,
  intro,
  handle,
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
      <div className="rounded-2xl border border-dashed border-input px-5 py-4 text-sm text-muted-foreground">
        {unavailable}
      </div>
    )
  }

  const bip353 = handle ?? `₿${username}@${domain}`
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

  // Taking a value down stays possible after the operator turns it off.
  const removeButton = isOwner && current && (
    <Button
      type="button"
      variant="outline"
      disabled={saving}
      onClick={() => void save(null)}
    >
      Remove
    </Button>
  )

  return (
    <Card className="rounded-2xl">
      <CardContent className="flex flex-col gap-5 p-5">
        <p className="text-sm leading-relaxed text-muted-foreground">
          {intro} <span className="font-mono text-foreground">{bip353}</span>.
        </p>
        {current && (
          <div className="lw-inset flex items-center justify-between gap-2 rounded-xl py-0.5 pl-4 pr-0.5">
            <span className="min-w-0 break-all font-mono text-sm">
              {bip353}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label="Copy address"
              className="shrink-0 text-muted-foreground hover:text-foreground"
              onClick={async () => {
                if (await copyText(bip353)) toast.success('Copied')
                else toast.error('Could not copy')
              }}
            >
              <Copy />
            </Button>
          </div>
        )}
        {editable ? (
          <form
            className="flex flex-col gap-2.5"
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
            {/* Several of these cards share a page, so no card owns the
                primary fill: the action is glass until the page gives it one. */}
            <div className="mt-1.5 flex flex-wrap gap-2">
              <Button
                type="submit"
                variant="secondary"
                disabled={!trimmed || !dirty || saving}
              >
                {current ? 'Update' : 'Publish'}
              </Button>
              {removeButton}
            </div>
          </form>
        ) : (
          current && (
            <div className="flex flex-col items-start gap-4">
              <p className="w-full break-all rounded-xl bg-white/5 px-4 py-3 font-mono text-xs leading-relaxed text-muted-foreground">
                {current}
              </p>
              {removeButton}
            </div>
          )
        )}
      </CardContent>
    </Card>
  )
}
