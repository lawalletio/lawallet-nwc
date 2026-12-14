'use client'

import React from 'react'
import { Handle, Position, type NodeProps } from '@xyflow/react'
import {
  AtSign,
  CreditCard,
  MapPin,
  Plus,
  Star,
  Wallet,
  Waypoints
} from 'lucide-react'
import { toast } from 'sonner'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { useRemoteWalletMutations } from '@/lib/client/hooks/use-remote-wallets'
import { useHover } from './hover-context'
import { WalletLiveBalance } from './wallet-live-balance'

/**
 * Visual conventions shared by every node in the connection map:
 *  - Fixed width so edges line up cleanly between three columns.
 *  - LAs are the LEFT column; they emit from their RIGHT handle into the
 *    wallet's LEFT-side target handle (`from-la`).
 *  - Cards are the RIGHT column; they emit from their LEFT handle into
 *    the wallet's RIGHT-side target handle (`from-card`).
 *  - Wallets sit in the MIDDLE and expose two target handles, one per
 *    side, so the edges from LAs (coming from the left) and Cards
 *    (coming from the right) meet the node head-on rather than wrapping
 *    around.
 *  - Dimming reads from `HoverContext` instead of node `data` so the
 *    `nodes` array stays stable across hover changes (no flicker).
 *
 * Handle ids — referenced from `buildGraph` in `connection-map.tsx` so
 * edges know which side to attach to. The two edge families flow in
 * OPPOSITE directions to keep both ends of every edge draggable:
 *
 *  - LA edges  flow LA → wallet:   `la:*` SOURCE `out`  → `wallet:*` TARGET `from-la`
 *  - Card edges flow wallet → card: `wallet:*` SOURCE `to-card` → `card:*` TARGET `in`
 *
 *  xyflow only lets the user drag from source handles, so each draggable
 *  endpoint must be the SOURCE of its edge. Flipping the card edges
 *  this way means the wallet's right dot can initiate a connection to a
 *  card — which is what the user actually wants ("attach a card to this
 *  wallet"). The API binding is still `card.remoteWalletId = wallet.id`
 *  regardless of which way the visual arrow points.
 *
 * Connectability — both ends of both edge families are now interactive,
 * so the JSX uses xyflow's defaults (`isConnectable` unset = true).
 */
const NODE_WIDTH = 232

interface LightningAddressNodeData {
  username: string
  domain: string
  mode: string
  /** Mirrors `WalletAddress.isPrimary` — paints the star next to the address. */
  isPrimary: boolean
}

interface CardNodeData {
  /** Card "name": the bound LA username if paired, otherwise a truncated id. */
  label: string
  /** Design name (description). Falls back to "paired"/"unpaired" when null. */
  designName: string | null
  /** Design image URL for the thumbnail. Renders the CreditCard icon when null. */
  designImage: string | null
  paired: boolean
}

interface RemoteWalletNodeData {
  /** Raw wallet id (without the "wallet:" node-id prefix) for the balance hook. */
  walletId: string
  name: string
  type: string
  status: string
  isDefault: boolean
  isProxy: boolean
  proxyEnabled: boolean
}

interface ProxyDestinationNodeData {
  address: string
  sourceCount: number
}

function useDimmed(id: string): boolean {
  const { highlight } = useHover()
  return !!highlight && !highlight.nodes.has(id)
}

/**
 * The shell every node shares: the kit's card surface (diagonal gradient,
 * white 9% rim) at control radius.
 *
 * Hover is two opacity changes and nothing else, so a hover never repaints
 * the node or touches layout:
 *  - a node OUTSIDE the hovered chain steps back (opacity);
 *  - a node INSIDE it lights in the page tone: a `lw-tint` overlay (tone
 *    rim at 55%, tone fill at 12%) fades in under the content. The overlay
 *    is always mounted so the rim never transitions a box-shadow.
 */
function NodeShell({
  id,
  className,
  children
}: {
  id: string
  className?: string
  children: React.ReactNode
}) {
  const { highlight } = useHover()
  const lit = !!highlight && highlight.nodes.has(id)
  const dimmed = !!highlight && !lit
  return (
    <div
      className={cn(
        'lw-card relative isolate flex w-full items-center gap-3 rounded-xl px-3 py-2.5 transition-opacity',
        dimmed && 'opacity-60',
        className
      )}
      style={{ width: NODE_WIDTH }}
    >
      <span
        aria-hidden
        className={cn(
          'lw-tint pointer-events-none absolute inset-0 -z-10 rounded-[inherit] opacity-0 transition-opacity',
          lit && 'opacity-100'
        )}
      />
      {children}
    </div>
  )
}

/** The round icon seat on the left of a node. Neutral glass unless told otherwise. */
function NodeIcon({
  className,
  children
}: {
  className?: string
  children: React.ReactNode
}) {
  return (
    <span
      className={cn(
        'grid size-9 shrink-0 place-items-center rounded-full bg-white/8 text-foreground',
        className
      )}
    >
      {children}
    </span>
  )
}

/** Second line of a node: a mono tag (mode, type, counts). */
const TAG = 'lw-label mt-1.5 truncate text-[10px] text-subtle'

/** Lightning Address node — outbound handle on the right (binds to a wallet). */
export function LightningAddressNode({ id, data }: NodeProps) {
  const d = data as unknown as LightningAddressNodeData
  return (
    <NodeShell id={id} className="cursor-pointer">
      {/* The address IS Lightning, so its icon (and only its icon) carries
          the network's own colour. */}
      <NodeIcon className="bg-lw-lightning/16 text-lw-lightning-light">
        <AtSign className="size-4" />
      </NodeIcon>
      <div className="flex min-w-0 flex-col">
        <span className="flex items-center gap-1 text-[13px] font-semibold leading-tight">
          <span className="truncate">
            {d.username}
            <span className="font-normal text-muted-foreground">
              @{d.domain}
            </span>
          </span>
          {d.isPrimary && (
            <Star
              className="size-3 shrink-0 fill-tone-light text-tone-light"
              aria-label="Primary"
            />
          )}
        </span>
        <span className={TAG}>{d.mode}</span>
      </div>
      <Handle id="out" type="source" position={Position.Right} />
    </NodeShell>
  )
}

/**
 * Card node — TARGET handle on the LEFT (the cards column sits on the
 * right of the canvas, so the connection faces the wallets in the
 * middle). Cards are the *receiving* end of the wallet→card binding —
 * the wallet "owns" the card from the graph's perspective, which makes
 * the wallet's right dot the draggable initiator.
 *
 * Layout is a vertical stack: title on top, design image filling the
 * full content width below at credit-card aspect (≈ 8:5). The image is
 * what the admin actually recognises a card by, so it's the dominant
 * visual element rather than a tiny side thumb. When a card has no
 * design image (rare — legacy rows), we fall back to a small secondary
 * text line so the row still has two pieces of information.
 *
 * Because the card row is now taller than LAs / wallets, `buildGraph`
 * uses a separate `cardRowGap` in `NODE_LAYOUT` to lay out the cards
 * column.
 */
export function CardNode({ id, data }: NodeProps) {
  const d = data as unknown as CardNodeData
  return (
    <NodeShell id={id} className="cursor-pointer items-stretch p-3">
      <Handle id="in" type="target" position={Position.Left} />
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <span className="flex items-center gap-2 text-[13px] font-semibold leading-tight">
          <CreditCard className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="truncate">{d.label}</span>
        </span>
        {d.designImage ? (
          // Full-width credit-card-aspect preview. Plain <img> matches
          // the cards table convention (apps/web/app/admin/cards/page.tsx)
          // and avoids next/image's remote-pattern requirement.
          <img
            src={d.designImage}
            loading="lazy"
            decoding="async"
            alt={d.designName ?? 'Card design'}
            className="lw-card-art w-full border border-border object-cover"
          />
        ) : (
          <span className={cn(TAG, 'mt-0')}>
            {d.designName ?? (d.paired ? 'paired' : 'unpaired')}
          </span>
        )}
      </div>
    </NodeShell>
  )
}

/**
 * Remote wallet node — sits in the MIDDLE column with a handle on each
 * side. Both are interactive (defaults), but they belong to opposite
 * edge families:
 *   - `from-la` LEFT  handle is the TARGET of LA→wallet edges. Users
 *                     drag an LA edge's wallet end here to rebind /
 *                     disconnect.
 *   - `to-card` RIGHT handle is the SOURCE of wallet→card edges. Users
 *                     drag from this dot onto a card on the right
 *                     column to bind that card to this wallet.
 */
export function RemoteWalletNode({ id, data }: NodeProps) {
  const d = data as unknown as RemoteWalletNodeData
  // The status word sits on the tag line below, so the colour never
  // stands alone.
  const statusColor =
    d.status === 'ACTIVE'
      ? 'text-foreground'
      : d.status === 'DISABLED'
        ? 'text-subtle'
        : 'bg-danger/14 text-danger'
  return (
    <NodeShell id={id} className="cursor-pointer">
      <Handle id="from-la" type="target" position={Position.Left} />
      <NodeIcon className={statusColor}>
        <Wallet className="size-4" />
      </NodeIcon>
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="flex items-center gap-1 text-[13px] font-semibold leading-tight">
          <span className="truncate">{d.name}</span>
          {d.isDefault && (
            <Star
              className="size-3 shrink-0 fill-tone-light text-tone-light"
              aria-label="Primary"
            />
          )}
          {d.isProxy && (
            <Waypoints
              className={cn(
                'size-3 shrink-0',
                d.proxyEnabled ? 'text-success' : 'text-warning'
              )}
              aria-label={
                d.proxyEnabled
                  ? 'Forwarding proxy active'
                  : 'Forwarding proxy paused'
              }
            />
          )}
        </span>
        <span className={TAG}>
          {d.type} · {d.status.toLowerCase()}
          {/* The proxy glyph only changes colour, so say paused in words. */}
          {d.isProxy && !d.proxyEnabled && ' · proxy paused'}
        </span>
        {/* Live balance line — REVOKED wallets have no balance, pass null
            so the hook stays idle and the row shows the muted "— sats". */}
        <span className="mt-1.5">
          <WalletLiveBalance
            walletId={d.status === 'REVOKED' ? null : d.walletId}
            size="sm"
          />
        </span>
      </div>
      <Handle id="to-card" type="source" position={Position.Right} />
    </NodeShell>
  )
}

/** Read-only target shared by address proxies and wallet forwarding plans. */
export function ProxyDestinationNode({ id, data }: NodeProps) {
  const d = data as unknown as ProxyDestinationNodeData
  const { highlight, walletDestinationFocus } = useHover()
  const dimmed = !!highlight && !highlight.nodes.has(id)
  const hidden = walletDestinationFocus && dimmed
  return (
    <NodeShell
      id={id}
      className={cn(hidden && 'pointer-events-none opacity-0')}
    >
      <Handle
        id="in"
        type="target"
        position={Position.Left}
        isConnectable={false}
      />
      <NodeIcon>
        <MapPin className="size-4" aria-hidden />
      </NodeIcon>
      <div className="flex min-w-0 flex-col">
        <span className="truncate font-mono text-xs font-medium leading-tight">
          {d.address}
        </span>
        <span className={TAG}>
          {d.sourceCount} {d.sourceCount === 1 ? 'proxy route' : 'proxy routes'}
        </span>
      </div>
    </NodeShell>
  )
}

/**
 * Placeholder "ghost" wallet — shown in the middle column when the user has
 * no remote wallets yet AND the operator has enabled LNCurl. It's a pure
 * call-to-action: tap the button to mint a free disposable LNCurl wallet,
 * which (via `createLncurlWallet`'s cache invalidation) re-renders the map
 * with a real wallet node in its place. No handles — there's nothing to bind
 * to a wallet that doesn't exist yet.
 */
export function GhostWalletNode({ id }: NodeProps) {
  const dimmed = useDimmed(id)
  const { createLncurlWallet, loading } = useRemoteWalletMutations()

  async function handleCreate() {
    try {
      await createLncurlWallet()
      toast.success('LNCurl wallet created')
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : 'Could not create LNCurl wallet'
      )
    }
  }

  return (
    <div
      className={cn(
        'flex w-full flex-col items-center gap-3 rounded-2xl border border-dashed border-input bg-white/3 px-4 py-5 text-center transition-opacity',
        dimmed && 'opacity-60'
      )}
      style={{ width: NODE_WIDTH }}
    >
      <NodeIcon className="text-muted-foreground">
        <Wallet className="size-4" />
      </NodeIcon>
      <p className="text-xs leading-relaxed text-muted-foreground">
        No wallet yet. Spin up a free disposable LNCurl wallet to start
        receiving.
      </p>
      <Button size="sm" onClick={handleCreate} disabled={loading}>
        {loading ? <Spinner className="size-4" /> : <Plus className="size-4" />}
        Create LNCurl wallet
      </Button>
    </div>
  )
}

/** Inline column header rendered as an unselectable, non-draggable node. */
export function ColumnHeaderNode({ data }: NodeProps) {
  const d = data as unknown as { label: string }
  return (
    <div
      className="lw-label lw-label-slashes select-none px-1 leading-normal"
      style={{ width: NODE_WIDTH }}
    >
      {d.label}
    </div>
  )
}

/** Map of node `type` → component, passed to `<ReactFlow nodeTypes={…}>`. */
export const nodeTypes = {
  'lightning-address': LightningAddressNode,
  card: CardNode,
  'remote-wallet': RemoteWalletNode,
  'proxy-destination': ProxyDestinationNode,
  'ghost-wallet': GhostWalletNode,
  header: ColumnHeaderNode
}

/**
 * Layout constants for the three-column canvas. x-coords are evenly
 * spaced: NODE_WIDTH (232) per column + 142px gap = 374px stride. Total
 * canvas width is 232*3 + 142*2 = 980px, which sits at 100% zoom in the
 * narrowest desktop canvas (1280px window minus the sidebar); `fitView`
 * zooms out below that.
 */
export const NODE_LAYOUT = {
  width: NODE_WIDTH,
  /** Horizontal x of each column, left → right. */
  addressX: 40,
  walletX: 414,
  cardX: 788,
  /**
   * Gap from a column header (a mono eyebrow, ~18px tall) to its first
   * row: the label sits close to the group it names.
   */
  headerGap: 36,
  /**
   * Vertical stride for LA / wallet rows. Cards use a larger stride (see
   * `cardRowGap`) because the full-width design image makes the card node
   * noticeably taller. The tallest row (a wallet: name, tag, balance) is
   * ~76px, so 88 leaves the kit's 12px between related items.
   */
  rowGap: 88,
  /**
   * Vertical stride between consecutive card rows in the cards column.
   * Sized for the full-width 8:5 design preview (≈ 130px) + title +
   * padding, with some breathing room so adjacent cards never overlap.
   */
  cardRowGap: 200,
  /** Y of the first header in each column. */
  topY: 0
}
