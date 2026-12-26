'use client'

import { type ReactNode, useCallback, useEffect, useState } from 'react'
import { RefreshCw, RotateCw, Zap } from 'lucide-react'
import { toast } from 'sonner'
import { useAuth } from '@/components/admin/auth-context'
import { EndpointError } from '@/components/admin/endpoint-error'
import {
  Field,
  FieldMessage,
  Notice,
  SettingRow,
  SettingsSection
} from '@/components/admin/settings/settings-layout'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from '@/components/ui/alert-dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/ui/spinner'
import { Switch } from '@/components/ui/switch'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from '@/components/ui/table'

interface ProxyConfig {
  enabled: boolean
  feeBps: number
  walletId: string
  hasNwc: boolean
  hasReceiptNsec: boolean
  receiptPubkey: string | null
  vaultConfigured: boolean
  listenerEnabled: boolean
  outstandingPayments: number
  capabilities: {
    methods?: string[]
    notifications?: string[]
  } | null
  balanceMsats: string | null
  lastProbeAt: string | null
  lastProbeError: string | null
  lastListenerSeenAt: string | null
  lastCronAt: string | null
  /** Non-null once the listener reported the proxy wallet dead (auto-archive). */
  archivedAt?: string | null
  archivedReason?: string | null
}

/** The fields one save sends; what is left out stays as stored. */
interface ProxyPatch {
  enabled?: boolean
  feeBps?: number
  nwcUri?: string
  receiptNsec?: string
}

interface ProxyPaymentRow {
  id: string
  username: string
  destination: string
  status: string
  grossAmountMsats: string
  serviceFeeMsats: string
  destinationAmountMsats: string
  routingFeeMsats: string | null
  nextRetryAt: string
  lastError: string | null
  currentAttempt: {
    bolt11: string
    attemptNo: number
    status: string
    expiresAt: string
    error: string | null
  } | null
  attemptCount: number
}

export function ProxyServiceSection() {
  const { apiClient } = useAuth()
  const [config, setConfig] = useState<ProxyConfig | null>(null)
  const [payments, setPayments] = useState<ProxyPaymentRow[]>([])
  const [nwcUri, setNwcUri] = useState('')
  const [receiptNsec, setReceiptNsec] = useState('')
  /** What the admin typed; null while the field shows the stored fee. */
  const [typedFee, setTypedFee] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<Error | null>(null)
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [confirming, setConfirming] = useState<ProxyPaymentRow | null>(null)

  const load = useCallback(async () => {
    const [nextConfig, queue] = await Promise.all([
      apiClient.get<ProxyConfig>('/api/settings/lud16-proxy'),
      apiClient.get<{ payments: ProxyPaymentRow[] }>(
        '/api/settings/lud16-proxy/payments'
      )
    ])
    setConfig(nextConfig)
    setPayments(queue.payments)
  }, [apiClient])

  /** Load what is stored, and say so when that fails. */
  const refresh = useCallback(async () => {
    try {
      await load()
      setLoadError(null)
    } catch (err) {
      const error =
        err instanceof Error ? err : new Error('Failed to load proxy')
      setLoadError(error)
      toast.error(error.message)
    } finally {
      setLoading(false)
    }
  }, [load])

  useEffect(() => {
    void refresh()
  }, [refresh])

  async function save(patch: ProxyPatch) {
    setSaving(true)
    try {
      const saved = await apiClient.put<Partial<ProxyConfig>>(
        '/api/settings/lud16-proxy',
        patch
      )
      // Only what was sent is saved: anything else typed stays in the form.
      if ('nwcUri' in patch) setNwcUri('')
      if ('receiptNsec' in patch) setReceiptNsec('')
      if ('feeBps' in patch) setTypedFee(null)
      // On screen at once, so a failed reload cannot leave the previous fee in
      // the field for the next save to send.
      setConfig(current => current && { ...current, ...saved })
      toast.success(
        patch.enabled === false ? 'Proxy turned off' : 'Proxy settings saved'
      )
      await refresh()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save proxy')
    } finally {
      setSaving(false)
    }
  }

  async function testProxy() {
    setTesting(true)
    try {
      const result = await apiClient.post<{
        ok: boolean
        balanceMsats?: number
        error?: string
      }>('/api/settings/lud16-proxy/test')
      if (!result.ok) throw new Error(result.error || 'Proxy test failed')
      toast.success(
        `Proxy wallet ready (${formatSats(String(result.balanceMsats ?? 0))} sats)`
      )
      await refresh()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Proxy test failed')
    } finally {
      setTesting(false)
    }
  }

  async function retry(id: string) {
    try {
      await apiClient.post(
        `/api/settings/lud16-proxy/payments/${encodeURIComponent(id)}/retry`
      )
      toast.success('Settlement queued for retry')
      await refresh()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Retry failed')
    }
  }

  if (!config) {
    return (
      <SettingsSection title={PROXY_TITLE} description={PROXY_DESCRIPTION}>
        {loading ? (
          <div className="flex items-center justify-center py-8">
            <Spinner size={24} />
          </div>
        ) : (
          <EndpointError
            error={loadError}
            label="Couldn’t load the proxy settings"
            onRetry={() => {
              setLoading(true)
              void refresh()
            }}
          />
        )}
      </SettingsSection>
    )
  }

  const feePercent = typedFee ?? (config.feeBps / 100).toFixed(2)
  const feeBps = parseFeeBps(feePercent)

  const canEnable =
    config.vaultConfigured &&
    config.listenerEnabled &&
    (config.hasNwc || nwcUri.trim().length > 0) &&
    (config.hasReceiptNsec || receiptNsec.trim().length > 0)

  return (
    <>
      <SettingsSection title={PROXY_TITLE} description={PROXY_DESCRIPTION}>
        <SettingRow
          title="Enable deferred forwarding"
          description={
            <>
              <p>
                Requires the listener and NWC_VAULT_SECRET on both services.
              </p>
              {!config.vaultConfigured && (
                <FieldMessage variant="error" className="mt-1.5">
                  NWC_VAULT_SECRET is not configured on the web service.
                </FieldMessage>
              )}
              {!config.listenerEnabled && (
                <FieldMessage variant="error" className="mt-1.5">
                  Enable the NWC listener before enabling the proxy.
                </FieldMessage>
              )}
            </>
          }
        >
          <Switch
            checked={config.enabled}
            disabled={
              saving || (!config.enabled && (!canEnable || feeBps === null))
            }
            onCheckedChange={enabled =>
              void save({
                enabled,
                ...(enabled && nwcUri ? { nwcUri } : {}),
                ...(enabled && receiptNsec ? { receiptNsec } : {}),
                ...(enabled && feeBps !== null ? { feeBps } : {})
              })
            }
          />
        </SettingRow>

        <Field label="Proxy NWC URI" htmlFor="proxy-nwc">
          <Input
            id="proxy-nwc"
            type="password"
            value={nwcUri}
            placeholder={
              config.hasNwc
                ? '(configured — enter to rotate)'
                : 'nostr+walletconnect://…'
            }
            onChange={event => setNwcUri(event.target.value)}
          />
        </Field>
        <Field
          label="Zap receipt signer"
          htmlFor="proxy-nsec"
          hint={
            config.receiptPubkey && (
              <span className="break-all font-mono text-xs">
                pubkey {config.receiptPubkey}
              </span>
            )
          }
        >
          <Input
            id="proxy-nsec"
            type="password"
            value={receiptNsec}
            placeholder={
              config.hasReceiptNsec
                ? '(configured — enter to rotate)'
                : 'nsec1… or 64-character hex'
            }
            onChange={event => setReceiptNsec(event.target.value)}
          />
        </Field>
        <Field
          label="Service fee (%)"
          htmlFor="proxy-fee"
          className="max-w-xs"
          error={
            feeBps === null && 'Enter a fee from 0 to 10. For no fee, enter 0.'
          }
        >
          <Input
            id="proxy-fee"
            type="number"
            min="0"
            max="10"
            step="0.01"
            value={feePercent}
            className="tabular-nums"
            aria-invalid={feeBps === null}
            onChange={event => setTypedFee(event.target.value)}
          />
        </Field>
        <div className="flex flex-wrap gap-2">
          <Button
            disabled={saving || feeBps === null}
            onClick={() =>
              feeBps !== null &&
              void save({
                feeBps,
                ...(nwcUri ? { nwcUri } : {}),
                ...(receiptNsec ? { receiptNsec } : {})
              })
            }
          >
            {saving && <Spinner size={16} />}
            Save proxy
          </Button>
          <Button
            variant="outline"
            disabled={testing || !config.hasNwc}
            onClick={() => void testProxy()}
          >
            {testing ? <Spinner size={16} /> : <Zap />}
            Test wallet
          </Button>
          <Button variant="ghost" onClick={() => void refresh()}>
            <RefreshCw />
            Refresh
          </Button>
        </div>
        {config.archivedAt && (
          <Notice variant="danger" role="status" title="Proxy wallet archived">
            Proxy wallet auto-archived on{' '}
            {new Date(config.archivedAt).toLocaleString()}
            {config.archivedReason === 'warmup_failed'
              ? ': its NWC connection never completed warm-up.'
              : ': it went more than 48 hours without a sign of life.'}{' '}
            Intake is off. Fix or replace the NWC URI, then enable the proxy
            again.
          </Notice>
        )}
        <dl className="lw-hairline grid grid-cols-2 gap-x-6 gap-y-4 border-t pt-5 sm:grid-cols-4">
          <ProxyStat label="Outstanding">
            {config.outstandingPayments}
          </ProxyStat>
          <ProxyStat label="Balance">
            {config.balanceMsats
              ? `${formatSats(config.balanceMsats)} sats`
              : 'not probed'}
          </ProxyStat>
          <ProxyStat label="Listener">
            {config.lastListenerSeenAt
              ? new Date(config.lastListenerSeenAt).toLocaleString()
              : 'not yet'}
          </ProxyStat>
          <ProxyStat label="Last cron">
            {config.lastCronAt
              ? new Date(config.lastCronAt).toLocaleString()
              : 'not yet'}
          </ProxyStat>
        </dl>
        {config.capabilities?.methods && (
          <FieldMessage>
            NWC methods:{' '}
            <span className="font-mono text-xs">
              {config.capabilities.methods.join(', ')}
            </span>
          </FieldMessage>
        )}
        {config.lastProbeError && (
          <FieldMessage variant="error">
            Last capability probe: {config.lastProbeError}
          </FieldMessage>
        )}
      </SettingsSection>

      <SettingsSection
        stacked
        title="Settlement queue"
        description="Source receipt, retained fee, destination invoice, and retry state."
      >
        <div className="overflow-x-auto rounded-2xl bg-white/5 inset-ring inset-ring-white/8">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Address</TableHead>
                <TableHead>Destination</TableHead>
                <TableHead className="whitespace-nowrap">
                  Gross / fee / net
                </TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Destination invoice</TableHead>
                <TableHead className="text-right">Action</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {payments.length === 0 ? (
                <TableRow>
                  <TableCell
                    colSpan={6}
                    className="py-10 text-muted-foreground sm:text-center"
                  >
                    No proxy settlements yet.
                  </TableCell>
                </TableRow>
              ) : (
                payments.map(payment => (
                  <TableRow key={payment.id}>
                    <TableCell className="font-mono">
                      {payment.username}
                    </TableCell>
                    <TableCell className="max-w-48 truncate font-mono">
                      {payment.destination}
                    </TableCell>
                    <TableCell className="whitespace-nowrap text-xs tabular-nums">
                      {formatSats(payment.grossAmountMsats)} /{' '}
                      {formatSats(payment.serviceFeeMsats)} /{' '}
                      {formatSats(payment.destinationAmountMsats)} sats
                      {payment.routingFeeMsats && (
                        <span className="block text-muted-foreground">
                          Routing fee {formatSats(payment.routingFeeMsats)} sats
                        </span>
                      )}
                    </TableCell>
                    <TableCell>
                      <Badge
                        variant={
                          payment.status === 'COMPLETED' ? 'success' : 'outline'
                        }
                      >
                        {payment.status}
                      </Badge>
                      <p className="mt-1 text-xs text-muted-foreground">
                        Next retry{' '}
                        {new Date(payment.nextRetryAt).toLocaleString()}
                      </p>
                      {payment.lastError && (
                        <p
                          className="mt-1 max-w-52 truncate text-xs text-danger"
                          title={payment.lastError}
                        >
                          {payment.lastError}
                        </p>
                      )}
                    </TableCell>
                    <TableCell className="text-xs">
                      {payment.currentAttempt
                        ? `#${payment.currentAttempt.attemptNo}/${payment.attemptCount} ${payment.currentAttempt.status} · expires ${new Date(payment.currentAttempt.expiresAt).toLocaleString()}`
                        : 'Not requested yet'}
                      {payment.currentAttempt && (
                        <p
                          className="max-w-52 truncate font-mono text-2xs text-subtle"
                          title={payment.currentAttempt.bolt11}
                        >
                          {payment.currentAttempt.bolt11}
                        </p>
                      )}
                    </TableCell>
                    <TableCell className="text-right">
                      {payment.status !== 'COMPLETED' && (
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() =>
                            payment.status === 'EXPIRED'
                              ? setConfirming(payment)
                              : void retry(payment.id)
                          }
                        >
                          <RotateCw />
                          Retry
                        </Button>
                      )}
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </div>
      </SettingsSection>
      <AlertDialog
        open={confirming !== null}
        onOpenChange={open => {
          if (!open) setConfirming(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Retry an expired payment?</AlertDialogTitle>
            <AlertDialogDescription>
              The proxy wallet is asked again whether the payer paid. If it
              confirms,{' '}
              {confirming && formatSats(confirming.destinationAmountMsats)} sats
              are forwarded to {confirming?.destination}. If you already
              refunded or settled this payment by hand, it may be forwarded
              again.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (confirming) void retry(confirming.id)
              }}
            >
              Retry payment
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

const PROXY_TITLE = 'Lightning Address proxy'
const PROXY_DESCRIPTION =
  'Receive locally, retain the configured fee, and forward only after the payer invoice settles.'

/** One figure of the proxy's health strip. */
function ProxyStat({
  label,
  children
}: {
  label: string
  children: ReactNode
}) {
  return (
    <div className="min-w-0">
      <dt className="text-[13px] text-subtle">{label}</dt>
      <dd className="mt-1 text-sm font-medium tabular-nums">{children}</dd>
    </div>
  )
}

/** The fee in basis points, or null when it is empty or not one the server takes. */
function parseFeeBps(percent: string): number | null {
  // Number('') is 0, which would save "no fee".
  if (!percent.trim()) return null
  const value = Number(percent)
  return value >= 0 && value <= 10 ? Math.round(value * 100) : null
}

function formatSats(msats: string): string {
  const value = Number(msats) / 1000
  return Number.isFinite(value)
    ? value.toLocaleString(undefined, { maximumFractionDigits: 3 })
    : '—'
}
