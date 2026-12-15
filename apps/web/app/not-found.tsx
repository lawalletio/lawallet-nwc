import Link from 'next/link'
import { Compass } from 'lucide-react'
import { Button } from '@/components/ui/button'

export const metadata = { title: 'Page not found · LaWallet' }

// Shared by the landing, the wallet and the dashboard, so it stays in English
// and offers one way out: the root, which routes a signed-in user home.
export default function NotFound() {
  return (
    <main className="lw-backdrop flex min-h-dvh flex-col items-center justify-center px-6 py-16 text-center">
      <div className="lw-glass flex size-16 items-center justify-center rounded-full text-tone-light">
        <Compass className="size-7" />
      </div>
      <p className="lw-label lw-label-slashes mt-6">404</p>
      <h1 className="lw-headline mt-2">This page does not exist.</h1>
      <p className="mt-3 max-w-xs text-base text-muted-foreground">
        The link may be old, or the address was mistyped.
      </p>
      <Button asChild size="lg" className="mt-8 w-full max-w-xs">
        <Link href="/">Go home</Link>
      </Button>
    </main>
  )
}
