'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { AtSign, Plus } from 'lucide-react'
import { useApi } from '@/lib/client/hooks/use-api'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { useWalletNwcTransactions } from '@/components/wallet/nwc-provider'
import { QrDisplay } from '@/components/wallet/shared/qr-display'
import { useT } from '@/lib/client/i18n'

// Matches the credit's rise below: a payment's moment stays near a second.
const QR_CREDIT_MS = 1_200

interface UserMeResponse {
  lightningAddress: string | null
  effectiveNwcString: string | null
}

export function ReceiveAddressStep() {
  const t = useT()
  const { data: me, loading } = useApi<UserMeResponse>('/api/users/me')
  const [credit, setCredit] = useState<{
    id: string
    amountSats: number
  } | null>(null)

  useWalletNwcTransactions(tx => {
    if (tx.type !== 'incoming') return
    setCredit({ id: tx.paymentHash, amountSats: tx.amountSats })
  })

  useEffect(() => {
    if (!credit) return
    const timer = window.setTimeout(() => setCredit(null), QR_CREDIT_MS)
    return () => window.clearTimeout(timer)
  }, [credit])

  if (loading) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3">
        <Spinner size={24} className="text-tone-light" aria-hidden />
        <span className="text-sm text-muted-foreground">
          {t.common.loading}
        </span>
      </div>
    )
  }

  if (!me?.lightningAddress) {
    return (
      <div className="flex flex-1 animate-fade flex-col items-center justify-center gap-5 px-6 text-center">
        <span className="lw-tint flex size-14 items-center justify-center rounded-full text-tone-light">
          <AtSign className="size-6" aria-hidden />
        </span>
        <p className="max-w-xs text-[15px] leading-relaxed text-muted-foreground">
          {t.receive.noAddress}
        </p>
        <Button asChild>
          <Link href="/wallet/claim-username">{t.receive.claimUsername}</Link>
        </Button>
      </div>
    )
  }

  return (
    <div className="flex flex-1 flex-col px-4">
      <div className="flex flex-1 animate-fade flex-col items-center justify-center gap-6 py-4">
        <p className="lw-label lw-label-slashes">{t.send.kind.address}</p>
        <QrDisplay
          value={me.lightningAddress}
          caption={me.lightningAddress}
          uppercasePayload={false}
          overlay={
            credit ? (
              <span
                key={credit.id}
                role="status"
                aria-atomic="true"
                className="pointer-events-none absolute inset-0 flex animate-qr-credit items-center justify-center motion-reduce:animate-fade"
              >
                <span className="lw-float lw-balance rounded-pill px-5 py-2.5 text-3xl text-success">
                  +{credit.amountSats.toLocaleString()}
                </span>
              </span>
            ) : null
          }
        />
      </div>

      <div className="shrink-0 pb-[calc(1rem+env(safe-area-inset-bottom))] pt-3">
        <Button asChild size="lg" className="w-full">
          <Link href="/wallet/receive/amount">
            <Plus />
            {t.receive.requestAmount}
          </Link>
        </Button>
      </div>
    </div>
  )
}
