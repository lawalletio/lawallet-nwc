'use client'

import { useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { toast } from 'sonner'
import { ArrowRight } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/ui/spinner'
import { AmountKeypad } from '@/components/wallet/shared/amount-keypad'
import { AmountDisplay } from '@/components/wallet/shared/amount-display'
import { CurrencyToggle } from '@/components/wallet/shared/currency-toggle'
import { useAmountCurrencyInput } from '@/components/wallet/shared/use-amount-currency-input'
import { useApi, invalidateApiPath } from '@/lib/client/hooks/use-api'
import { useSettings } from '@/lib/client/hooks/use-settings'
import { resolveFreshUserNwc, resolveUserNwc } from '@/lib/client/wallet-nwc'
import { useAuth } from '@/components/admin/auth-context'
import { makeInvoice } from '@/lib/client/nwc'
import { receiveActions } from '@/lib/client/wallet-flow-store'
import { trackEvent } from '@/lib/analytics/gtag'
import { AnalyticsEvent } from '@/lib/analytics/events'
import { useT } from '@/lib/client/i18n'
import { nwcErrorText } from '@/lib/client/i18n/errors'

interface UserMeResponse {
  effectiveNwcString: string | null
  nwcString: string
}

export function ReceiveAmountStep() {
  const router = useRouter()
  const t = useT()
  const { apiClient } = useAuth()
  const { data: me } = useApi<UserMeResponse>('/api/users/me')
  const { data: settings } = useSettings()
  const effectiveNwc = resolveUserNwc(me)
  const autoCreate = settings?.lncurl_auto_create === 'true'
  const {
    value,
    onAmountChange,
    currencyCode,
    onCurrencyChange,
    canonicalAmount,
    displayUnit,
    activeCurrencies,
    integerOnly,
    fixedDecimalDigits,
    maxDecimalDigits
  } = useAmountCurrencyInput()

  const [description, setDescription] = useState('')
  const [loading, setLoading] = useState(false)
  const noteRef = useRef<HTMLInputElement>(null)
  // Enter reaches `create` without the button, so `loading` cannot lock it.
  const creating = useRef(false)
  // The wallet can answer after the user left; that invoice is not wanted.
  const left = useRef(false)

  useEffect(() => {
    // Re-entering this route always starts a new request. A leftover
    // amount/invoice from a previous visit would otherwise hydrate the
    // keypad (or get reused if the user backs from the invoice screen).
    receiveActions.reset()
    trackEvent(AnalyticsEvent.WALLET_RECEIVE_STARTED)
    left.current = false
    return () => {
      left.current = true
    }
  }, [])

  async function create() {
    if (canonicalAmount === null || creating.current) return
    creating.current = true
    setLoading(true)
    receiveActions.setAmount(canonicalAmount)
    receiveActions.setDescription(description)
    try {
      // Re-read /me first so a DEAD courtesy wallet is replaced before
      // make_invoice. Auto-create still covers an account that has no wallet
      // yet when the operator mints one on demand.
      let nwc = await resolveFreshUserNwc(
        () => apiClient.get<UserMeResponse>('/api/users/me'),
        effectiveNwc
      )
      invalidateApiPath('/api/users/me')
      if (!nwc && autoCreate) {
        await apiClient.post('/api/remote-wallets/lncurl', {})
        const fresh = await apiClient.get<UserMeResponse>('/api/users/me')
        nwc = resolveUserNwc(fresh)
        invalidateApiPath('/api/users/me')
        invalidateApiPath('/api/remote-wallets')
      }
      if (left.current) return
      if (!nwc) {
        toast.error(t.receive.noWallet)
        return
      }
      const invoice = await makeInvoice(nwc, canonicalAmount, description)
      if (left.current) return
      trackEvent(AnalyticsEvent.WALLET_RECEIVE_INVOICE_GENERATED)
      receiveActions.setInvoice(invoice)
      router.push('/wallet/receive/invoice')
    } catch (err) {
      if (left.current) return
      const message = nwcErrorText(t, err)
      receiveActions.setError(message)
      toast.error(message)
    } finally {
      creating.current = false
      setLoading(false)
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 px-4">
      <div className="flex min-h-0 flex-1 flex-col justify-between gap-5">
        <div className="flex flex-col items-center gap-4">
          <AmountDisplay value={value} unit={displayUnit} className="py-2" />
          <CurrencyToggle
            currencies={activeCurrencies}
            value={currencyCode}
            onChange={onCurrencyChange}
          />
        </div>

        <AmountKeypad
          value={value}
          onChange={onAmountChange}
          integerOnly={integerOnly}
          fixedDecimalDigits={fixedDecimalDigits}
          maxDecimalDigits={maxDecimalDigits}
          disabled={loading}
          noteRef={noteRef}
          onSubmit={create}
          className="min-h-0 flex-1 grid-rows-4 gap-2"
          buttonClassName="h-full min-h-[52px]"
        />
      </div>

      <div className="flex shrink-0 flex-col gap-3 pb-[calc(1rem+env(safe-area-inset-bottom))] pt-1">
        <Input
          ref={noteRef}
          placeholder={t.receive.notePlaceholder}
          value={description}
          onChange={e => setDescription(e.target.value)}
          disabled={loading}
        />
        <Button
          type="button"
          size="lg"
          onClick={create}
          disabled={
            canonicalAmount === null ||
            loading ||
            (!effectiveNwc && !autoCreate)
          }
          className="w-full"
        >
          {loading ? (
            <>
              <Spinner size={16} className="text-current" />
              {t.receive.creatingInvoice}
            </>
          ) : (
            <>
              {t.common.continue}
              <ArrowRight />
            </>
          )}
        </Button>
      </div>
    </div>
  )
}
