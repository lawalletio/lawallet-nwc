import type { Metadata } from 'next'
import { pinnedServerUrl } from '@/lib/api-server-url'
import { ApiDocsClient } from './api-docs-client'

export const metadata: Metadata = {
  title: 'LaWallet NWC API Reference',
  description:
    'Interactive OpenAPI 3.1 reference with a NIP-98 signer powered by browser extensions (NIP-07).'
}

// `OPENAPI_SERVER_URL` is read when the page is served, not when it is built.
export const dynamic = 'force-dynamic'

export default function ApiDocsPage() {
  return (
    <>
      {/* Hide Scalar's "Powered by Scalar" branding (footer link + sidebar
          version chip). Both link to scalar.com — selectors target the
          href (with or without its campaign query) so they survive Scalar
          class-name changes. */}
      <style>{`
        a[href="https://www.scalar.com"],
        a[href*="scalar.com/?utm_source=powered-by"],
        .scalar-version-number,
        .disclaimerLink {
          display: none !important;
        }
      `}</style>
      <ApiDocsClient defaultServer={pinnedServerUrl()} />
    </>
  )
}
