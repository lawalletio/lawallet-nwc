import type { Metadata } from 'next'
import { ClaimLanding } from '@/components/withdraw-link/claim-landing'
import { I18nProvider } from '@/lib/client/i18n'

export const metadata: Metadata = {
  title: 'Claim your sats',
  // The URL is a bearer credential: keep it out of indexes and referrers.
  robots: { index: false, follow: false },
  referrer: 'no-referrer'
}

/**
 * `/w/[token]` — public landing for a withdraw link. Short on purpose: the
 * share QR encodes this URL plus the LNURL fallback. Opening it never claims;
 * all logic lives in the client component.
 */
export default async function WithdrawLinkPage({
  params
}: {
  params: Promise<{ token: string }>
}) {
  const { token } = await params
  return (
    <I18nProvider>
      <ClaimLanding token={token} />
    </I18nProvider>
  )
}
