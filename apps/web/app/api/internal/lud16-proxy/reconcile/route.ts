import { after, NextResponse } from 'next/server'
import { z } from 'zod'
import { logger } from '@/lib/logger'
import { expireStaleInvoices } from '@/lib/maintenance/expire-invoices'
import { runRetention } from '@/lib/maintenance/retention'
import { reportError } from '@/lib/observability/report'
import { readAuthenticatedListenerBody } from '@/lib/proxy/internal-auth'
import { reconcileProxyPayments } from '@/lib/proxy/reconcile'
import { reconcileRemoteWalletForwarding } from '@/lib/remote-wallet-forwarding/reconcile'
import { reconcileInvoiceZapReceipts } from '@/lib/nostr/zap-receipts'
import { settlePendingZapInvoices } from '@/lib/nostr/zap-settlement'
import { reconcileRemoteWalletNotifications } from '@/lib/remote-wallet-notifications/reconcile'
import { reconcilePendingSwaps } from '@/lib/integrations/swaps'
import { reconcileDueWithdrawLinks } from '@/lib/withdraw-links/reconcile'
import { withErrorHandling } from '@/types/server/error-handler'
import { ValidationError } from '@/types/server/errors'

// The jobs run after the response, all inside this limit, and some have no
// bound of their own. The withdraw-link sweep alone can take 80 s
// (`SWEEP_LOOKUP_WAIT_MS`).
export const maxDuration = 300

const bodySchema = z.object({
  settlementIds: z.array(z.string().min(1)).max(10).optional(),
  forwardingReceiptIds: z.array(z.string().min(1)).max(10).optional()
})

export const POST = withErrorHandling(async (request: Request) => {
  const raw = await readAuthenticatedListenerBody(request)
  let json: unknown
  try {
    json = raw ? JSON.parse(raw) : {}
  } catch {
    throw new ValidationError('Invalid JSON body')
  }
  const parsed = bodySchema.safeParse(json)
  if (!parsed.success) {
    throw new ValidationError('Invalid request data', parsed.error.issues)
  }
  after(async () => {
    const jobs = {
      reconcileProxyPayments: reconcileProxyPayments({
        ids: parsed.data.settlementIds
      }),
      reconcileRemoteWalletForwarding: reconcileRemoteWalletForwarding({
        ids: parsed.data.forwardingReceiptIds
      }),
      reconcileInvoiceZapReceipts: reconcileInvoiceZapReceipts(),
      // Safety net: an operator running a listener old enough to lack the
      // dedicated zap-settle timer still gets zaps settled on this tick.
      settlePendingZapInvoices: settlePendingZapInvoices(),
      reconcileRemoteWalletNotifications: reconcileRemoteWalletNotifications(),
      // Cash-out swaps: follow the provider's bank transfer so status (and
      // the owner's SSE refresh) moves without anyone polling.
      reconcilePendingSwaps: reconcilePendingSwaps(),
      // Withdraw-link claims whose outcome is still open: every other lookup
      // happens on a read, and nobody may ever read these again.
      reconcileDueWithdrawLinks: reconcileDueWithdrawLinks(),
      // Housekeeping rides the same durable tick: web has no scheduler of its
      // own on serverless. Retention throttles itself to once an hour.
      expireStaleInvoices: expireStaleInvoices(),
      runRetention: runRetention()
    }
    // allSettled, not all: one rejection must not settle this task early and
    // let a serverless instance freeze while the other jobs are mid-flight.
    const results = await Promise.allSettled(Object.values(jobs))
    Object.keys(jobs).forEach((job, i) => {
      const result = results[i]
      if (result.status === 'rejected') {
        logger.error({ err: result.reason, job }, 'reconcile_tick.job_failed')
        reportError(result.reason, `reconcile-tick:${job}`)
      }
    })
  })
  return NextResponse.json({ accepted: true })
})
