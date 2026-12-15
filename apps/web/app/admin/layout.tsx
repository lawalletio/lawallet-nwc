import type React from 'react'
import type { Metadata } from 'next'
import { AdminProviders } from '@/components/admin/admin-providers'

export const metadata: Metadata = {
  title: 'Admin · LaWallet',
  description: 'Run your community: addresses, cards, wallets and settings.'
}

export default function AdminLayout({
  children
}: {
  children: React.ReactNode
}) {
  return <AdminProviders>{children}</AdminProviders>
}
