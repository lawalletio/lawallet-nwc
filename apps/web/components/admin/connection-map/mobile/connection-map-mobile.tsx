'use client'

import React, { useMemo, useState } from 'react'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { EndpointError } from '@/components/admin/endpoint-error'
import { Spinner } from '@/components/ui/spinner'
import { useRemoteWallets } from '@/lib/client/hooks/use-remote-wallets'
import { useMyAddresses } from '@/lib/client/hooks/use-wallet-addresses'
import { useMyCards } from '@/lib/client/hooks/use-cards'
import { useSettings } from '@/lib/client/hooks/use-settings'
import { useRemoteWalletForwardingMap } from '@/lib/client/hooks/use-remote-wallet-forwarding'
import {
  ConnectionDetailDialog,
  type ConnectionSelection
} from '../connection-detail-dialog'
import { AddressTab } from './address-tab'
import { CardTab } from './card-tab'
import { WalletTab } from './wallet-tab'
import { DestinationTab } from './destination-tab'
import { withDerivedPrimaryWalletFlags } from '../primary-wallet'
import { indexProxyDestinations } from '../proxy-destinations'

/** A tab's list, or why it is not there: a list that was not read is not empty. */
function WhenRead({
  read,
  label,
  children
}: {
  read: { data: unknown; error: Error | null; refetch: () => unknown }
  label: string
  children: React.ReactNode
}) {
  if (read.data) return <>{children}</>
  if (!read.error)
    return <Spinner size={24} className="mx-auto mt-8 text-muted-foreground" />
  return (
    <EndpointError
      error={read.error}
      label={label}
      onRetry={() => void read.refetch()}
    />
  )
}

/**
 * Mobile / tablet (<1024 px) Connection Map — three tabs (Addresses ·
 * Wallets · Cards) instead of the desktop xyflow canvas (#235). Same
 * data hooks; rebinds happen via tap-chip bottom-sheet pickers in the
 * Addresses / Cards tabs. Tapping a row opens the SAME shared
 * `ConnectionDetailDialog` the desktop canvas uses, so detail / send /
 * receive behaviour is identical across layouts.
 */
export function ConnectionMapMobile() {
  const { data: settings } = useSettings()
  const walletsRead = useRemoteWallets()
  const addressesRead = useMyAddresses()
  const { data: wallets, loading: walletsLoading } = walletsRead
  const { data: addresses, loading: addressesLoading } = addressesRead
  // `/api/wallet/cards` is per-caller — every authenticated user gets the
  // cards paired to themselves (an admin included). Mirrors the desktop map.
  const cardsRead = useMyCards()
  const { data: cards, loading: cardsLoading } = cardsRead
  const forwardingRead = useRemoteWalletForwardingMap()
  const { data: forwardingMap, loading: forwardingLoading } = forwardingRead

  const domain = settings?.domain || 'your-domain'
  const loading =
    walletsLoading || addressesLoading || cardsLoading || forwardingLoading

  // Row tap → shared detail dialog (Address / Wallet / Card bodies).
  const [selected, setSelected] = useState<ConnectionSelection>(null)

  const addressList = addresses ?? []
  const walletList = useMemo(
    () => withDerivedPrimaryWalletFlags(wallets, addresses),
    [wallets, addresses]
  )
  const cardList = cards ?? []
  const proxyDestinations = useMemo(
    () => indexProxyDestinations(addresses, forwardingMap?.actions ?? null),
    [addresses, forwardingMap?.actions]
  )

  if (
    loading &&
    !walletList.length &&
    !addressList.length &&
    !cardList.length
  ) {
    return (
      <div className="flex h-full items-center justify-center">
        <Spinner size={24} className="text-muted-foreground" />
      </div>
    )
  }

  // Why the wallet of an address or a card cannot be changed.
  const walletsNotice = (
    <EndpointError
      error={wallets ? null : walletsRead.error}
      label="Could not read your wallets"
      onRetry={() => void walletsRead.refetch()}
      className="mb-4"
    />
  )

  return (
    <div className="flex h-full flex-col">
      <Tabs defaultValue="addresses" className="flex min-h-0 flex-1 flex-col">
        {/* Three tabs share the width; a fourth (Destinations) makes the
            list scroll sideways instead of squeezing the labels. `pb-px`
            keeps each trigger's ink bar inside the scroll box. */}
        <div className="px-4 pt-2">
          <TabsList className="flex w-full overflow-x-auto pb-px [scrollbar-width:none]">
            <TabsTrigger value="addresses" className="flex-1">
              Addresses
              {addressList.length > 0 && (
                <span className="text-xs font-medium tabular-nums text-subtle">
                  {addressList.length}
                </span>
              )}
            </TabsTrigger>
            <TabsTrigger value="wallets" className="flex-1">
              Wallets
              {walletList.length > 0 && (
                <span className="text-xs font-medium tabular-nums text-subtle">
                  {walletList.length}
                </span>
              )}
            </TabsTrigger>
            <TabsTrigger value="cards" className="flex-1">
              Cards
              {cardList.length > 0 && (
                <span className="text-xs font-medium tabular-nums text-subtle">
                  {cardList.length}
                </span>
              )}
            </TabsTrigger>
            {proxyDestinations.length > 0 ? (
              <TabsTrigger value="destinations" className="flex-1">
                Destinations
                <span className="text-xs font-medium tabular-nums text-subtle">
                  {proxyDestinations.length}
                </span>
              </TabsTrigger>
            ) : null}
          </TabsList>
        </div>

        {/* Each panel scrolls independently below the fixed tab bar. The
            admin shell already keeps the page clear of the mobile tab bar
            and the safe area, so the list only needs its own breathing
            room at the end. */}
        <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-6 pt-4">
          <EndpointError
            error={forwardingMap ? null : forwardingRead.error}
            label="Could not read your forwarding destinations"
            onRetry={() => void forwardingRead.refetch()}
            className="mb-4"
          />
          <TabsContent value="addresses" className="mt-0">
            <WhenRead
              read={addressesRead}
              label="Could not read your addresses"
            >
              {walletsNotice}
              <AddressTab
                addresses={addressList}
                wallets={wallets && walletList}
                onOpenDetail={username => setSelected({ kind: 'la', username })}
              />
            </WhenRead>
          </TabsContent>
          <TabsContent value="wallets" className="mt-0">
            <WhenRead read={walletsRead} label="Could not read your wallets">
              <WalletTab
                wallets={walletList}
                addresses={addressList}
                cards={cardList}
                onOpenDetail={id => setSelected({ kind: 'wallet', id })}
              />
            </WhenRead>
          </TabsContent>
          <TabsContent value="cards" className="mt-0">
            <WhenRead read={cardsRead} label="Could not read your cards">
              {walletsNotice}
              <CardTab
                cards={cardList}
                wallets={wallets && walletList}
                onOpenDetail={id => setSelected({ kind: 'card', id })}
              />
            </WhenRead>
          </TabsContent>
          {proxyDestinations.length > 0 ? (
            <TabsContent value="destinations" className="mt-0">
              <DestinationTab
                destinations={proxyDestinations}
                wallets={walletList}
                domain={domain}
              />
            </TabsContent>
          ) : null}
        </div>
      </Tabs>

      <ConnectionDetailDialog
        selected={selected}
        onSelect={setSelected}
        addresses={addresses}
        cards={cards}
        wallets={walletList}
        domain={domain}
      />
    </div>
  )
}
