'use client'

import { useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { ArrowRight, CircleAlert } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { LightningAddressInput } from '@/components/wallet/shared/lightning-address-input'
import { parseDestination } from '@/lib/client/nwc/parse-destination'
import {
  sendActions,
  type ResolvedRecipient
} from '@/lib/client/wallet-flow-store'
import { contactsActions } from '@/lib/client/contacts-store'
import { useT } from '@/lib/client/i18n'
import { errorText } from '@/lib/client/i18n/errors'

/**
 * Send-flow recipient step. The field itself — suggestions, saved recipients,
 * avatars, keyboard handling — is the shared {@link LightningAddressInput};
 * what stays here is what only the send flow does: resolve the destination
 * (which may be a bolt11 or LNURL, not just an address) and route onward.
 */
export function RecipientInput() {
  const router = useRouter()
  const t = useT()
  const [value, setValue] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)

  // A lookup can outlive this screen; its answer is then no longer wanted.
  const left = useRef(false)
  useEffect(() => {
    left.current = false
    return () => {
      left.current = true
    }
  }, [])

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    await submitRecipient(value)
  }

  async function submitRecipient(nextValue: string) {
    const trimmedValue = nextValue.trim()
    if (!trimmedValue) return

    setValue(trimmedValue)
    setError(null)
    setLoading(true)

    try {
      const destination = parseDestination(trimmedValue)

      const recipient: ResolvedRecipient = {
        raw: trimmedValue,
        destination
      }

      // If the destination is a LUD-16 address, try to hydrate the profile
      // for a nicer preview. Best effort — a failed fetch still lets the flow
      // continue with just the raw address.
      if (
        destination.kind === 'lnurl-pay' &&
        'address' in destination &&
        destination.address
      ) {
        try {
          const res = await fetch(destination.lnurlpUrl, {
            headers: { accept: 'application/json' }
          })
          if (res.ok) {
            const meta = await res.json()
            if (meta && typeof meta.metadata === 'string') {
              const metaArr = safeParseMetadata(meta.metadata)
              const textPlain = metaArr.find(
                ([k]) => k === 'text/plain' || k === 'text/identifier'
              )?.[1]
              const imageEntry = metaArr.find(([k]) => k.startsWith('image/'))
              recipient.profile = {
                name: textPlain,
                image: imageEntry
                  ? `data:${imageEntry[0]};base64,${imageEntry[1]}`
                  : null
              }
            }
          }
        } catch {
          // ignore — best effort
        }
      }

      if (left.current) return
      sendActions.setRecipient(recipient)

      if (destination.kind === 'lnurl-pay' && destination.address) {
        contactsActions.upsertRecent({
          lightningAddress: destination.address,
          name: recipient.profile?.name ?? destination.username,
          avatarUrl: recipient.profile?.image ?? undefined
        })
        void contactsActions.hydrateNip05Profile(destination.address)
      }

      // If the invoice already carries an amount, skip the keypad.
      if (
        destination.kind === 'invoice' &&
        destination.amountSats !== null &&
        destination.amountSats > 0
      ) {
        sendActions.setAmount(destination.amountSats)
        router.push('/wallet/send/preview')
      } else {
        router.push('/wallet/send/amount')
      }
      // Leave the spinner up — this screen unmounts when the next one loads.
    } catch (err) {
      const message = errorText(t, err, t.send.invalidRecipient)
      setError(message)
      toast.error(message)
      setLoading(false)
    }
  }

  return (
    <form
      onSubmit={handleSubmit}
      className="flex min-h-0 flex-1 flex-col overflow-hidden px-4"
    >
      <div className="shrink-0 space-y-3 pb-4 pt-2">
        <label htmlFor="recipient" className="lw-label block">
          {t.send.to}
        </label>
        <LightningAddressInput
          id="recipient"
          variant="inline"
          allowNonAddress
          value={value}
          onChange={next => {
            setValue(next)
            setError(null)
          }}
          onSelect={next => void submitRecipient(next)}
          placeholder="satoshi@lawallet.ar, lnbc…, lnurl…"
          disabled={loading}
          autoFocus
        />
        {error && (
          <p className="flex animate-fade items-start gap-1.5 text-[13px] text-danger">
            <CircleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
            {error}
          </p>
        )}
      </div>

      <div className="flex min-h-0 flex-1 items-center justify-center">
        {loading && (
          <Spinner
            size={32}
            role="status"
            aria-label={t.send.loadingNext}
            className="text-tone-light"
          />
        )}
      </div>

      <div className="shrink-0 pb-[calc(1rem+env(safe-area-inset-bottom))] pt-3">
        <Button
          type="submit"
          size="lg"
          className="w-full"
          disabled={!value.trim() || loading}
          aria-busy={loading}
        >
          {loading ? (
            <Spinner size={16} className="text-current" />
          ) : (
            <>
              {t.common.continue}
              <ArrowRight />
            </>
          )}
        </Button>
      </div>
    </form>
  )
}

function safeParseMetadata(raw: string): Array<[string, string]> {
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed)
      ? parsed.filter(
          (p): p is [string, string] => Array.isArray(p) && p.length >= 2
        )
      : []
  } catch {
    return []
  }
}
