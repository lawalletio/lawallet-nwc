'use client'

import { useEffect } from 'react'

// global-error replaces the root layout, so this renders its own <html> and
// deliberately imports no app CSS: it is the page shown when the app itself
// could not render, so it depends on nothing. That is why the brand's token
// VALUES are written out here (Night, the text steps, danger, the Lightning
// fill, the motion curve) instead of the usual `var(--lw-*)` and Tailwind
// names — neither exists in this document. Keep them in step with
// app/brand/tokens.css. translate="no" mirrors the root layout.
const CSS = `
html,body{margin:0;height:100%;background:#0A0A0A;color-scheme:dark}
body{display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:100dvh;padding:64px 24px;box-sizing:border-box;text-align:center;color:#FFFFFF;font-family:Geist,ui-sans-serif,system-ui,sans-serif;-webkit-font-smoothing:antialiased}
.ge-disc{display:flex;align-items:center;justify-content:center;width:64px;height:64px;border-radius:50%;color:#F87171;background:rgb(248 113 113 / 0.14);box-shadow:inset 0 0 0 1px rgb(248 113 113 / 0.4)}
.ge-title{margin:24px 0 0;font-size:32px;line-height:1.05;font-weight:800;letter-spacing:-0.03em}
.ge-body{margin:12px 0 0;max-width:320px;font-size:16px;line-height:1.5;color:rgb(255 255 255 / 0.6)}
.ge-actions{display:flex;flex-direction:column;gap:8px;width:100%;max-width:320px;margin-top:32px}
.ge-btn{display:inline-flex;align-items:center;justify-content:center;height:56px;padding:0 28px;border:0;border-radius:999px;font-family:inherit;font-size:18px;font-weight:600;line-height:1;color:#FFFFFF;cursor:pointer;text-decoration:none;transition:transform 140ms cubic-bezier(0.2,0.7,0.3,1),background-color 140ms cubic-bezier(0.2,0.7,0.3,1)}
.ge-btn:active{transform:scale(0.96);transition-duration:80ms}
.ge-btn:focus-visible{outline:2px solid #82AFFF;outline-offset:3px}
.ge-primary{background:linear-gradient(rgb(255 255 255 / 0.28),transparent 50%),linear-gradient(#659DFF,#4C8DFF 50%,#2F579E);box-shadow:inset 0 1px 0 rgb(255 255 255 / 0.45),inset 0 0 0 1px rgb(255 255 255 / 0.14)}
.ge-primary:hover{filter:brightness(1.12)}
.ge-ghost{height:46px;font-size:15px;background:transparent}
.ge-ghost:hover{background:rgb(255 255 255 / 0.08)}
@media (prefers-reduced-motion:reduce){.ge-btn{transition-duration:1ms}}
`

export default function GlobalError({
  error,
  reset
}: {
  error: Error & { digest?: string }
  reset: () => void
}) {
  useEffect(() => {
    if (!process.env.NEXT_PUBLIC_SENTRY_DSN) return
    import('@sentry/nextjs').then(Sentry => Sentry.captureException(error))
  }, [error])

  return (
    <html lang="en" translate="no">
      <body>
        <style>{CSS}</style>
        <div className="ge-disc" aria-hidden>
          {/* Lucide's triangle-alert, inlined: no icon package here either. */}
          <svg
            width="28"
            height="28"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3" />
            <path d="M12 9v4" />
            <path d="M12 17h.01" />
          </svg>
        </div>
        <h1 className="ge-title">Something went wrong.</h1>
        <p className="ge-body">
          LaWallet hit an unexpected error. Try again, or go back home.
        </p>
        <div className="ge-actions">
          <button className="ge-btn ge-primary" onClick={() => reset()}>
            Try again
          </button>
          {/* A plain link on purpose: a full page load is the way out when
              the root layout itself failed. */}
          {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
          <a className="ge-btn ge-ghost" href="/">
            Go home
          </a>
        </div>
      </body>
    </html>
  )
}
