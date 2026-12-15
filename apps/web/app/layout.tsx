import type React from 'react'
import type { Metadata, Viewport } from 'next'
import { Geist, Geist_Mono } from 'next/font/google'
import { SpeedInsights } from '@vercel/speed-insights/next'
import { Providers } from './providers'
import { DevBanner } from '@/components/dev-banner'
import { themeBootScript } from '@/lib/client/theme-presets'
import './globals.css'

// The brand's two families. The variables feed Tailwind's `--font-sans` and
// `--font-mono` in globals.css, so `font-sans`, `font-mono` and preflight's
// html font all resolve to them.
const geist = Geist({ subsets: ['latin'], variable: '--font-geist' })
const geistMono = Geist_Mono({
  subsets: ['latin'],
  variable: '--font-geist-mono'
})

export const metadata: Metadata = {
  title: 'LaWallet NWC',
  description: 'Lightning Addresses for Everyone',
  // Page translators (Chrome/Google Translate) rewrap React-owned text nodes
  // in <font>, so React's next commit throws NotFoundError on insertBefore /
  // removeChild and the wallet crashes on navigation. The wallet ships its own
  // translations instead (lib/client/i18n).
  other: { google: 'notranslate' }
}

// Night, the brand's canvas: the browser chrome matches the page.
export const viewport: Viewport = { themeColor: '#0a0a0a' }

export default function RootLayout({
  children
}: {
  children: React.ReactNode
}) {
  return (
    <html
      lang="en"
      translate="no"
      className={`dark ${geist.variable} ${geistMono.variable}`}
      suppressHydrationWarning
    >
      <head>
        {/* Brand colour before first paint — see themeBootScript. */}
        <script dangerouslySetInnerHTML={{ __html: themeBootScript() }} />
      </head>
      <body className="flex h-dvh flex-col overflow-y-auto bg-background">
        {/* Visible only outside production (local `next dev`). */}
        {process.env.NODE_ENV !== 'production' && <DevBanner />}
        <Providers>{children}</Providers>
        {/* The script is served by Vercel only; self-hosted installs 404 it. */}
        {process.env.VERCEL && <SpeedInsights />}
      </body>
    </html>
  )
}
