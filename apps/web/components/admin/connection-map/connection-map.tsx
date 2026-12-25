'use client'

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Background,
  Controls,
  Panel,
  ReactFlow,
  ReactFlowProvider,
  useEdgesState,
  useNodesState,
  type Connection,
  type Edge,
  type FinalConnectionState,
  type HandleType,
  type Node
} from '@xyflow/react'
import '@xyflow/react/dist/style.css'
// Co-located brand styles for the canvas (controls, handles, wires) —
// imported AFTER the xyflow stylesheet.
import './connection-map.css'
import { MousePointerClick, Waypoints } from 'lucide-react'
import { toast } from 'sonner'
import {
  useRemoteWallets,
  type RemoteWalletData
} from '@/lib/client/hooks/use-remote-wallets'
import {
  useMyAddresses,
  useAddressMutations,
  type WalletAddress
} from '@/lib/client/hooks/use-wallet-addresses'
import {
  useMyCards,
  useMyCardMutations,
  type CardData
} from '@/lib/client/hooks/use-cards'
import { useSettings } from '@/lib/client/hooks/use-settings'
import { EndpointError } from '@/components/admin/endpoint-error'
import { Spinner } from '@/components/ui/spinner'
import { truncateHex } from '@/lib/client/format'
import {
  useRemoteWalletForwardingMap,
  type RemoteWalletForwardingMapAction
} from '@/lib/client/hooks/use-remote-wallet-forwarding'
import { nodeTypes, NODE_LAYOUT } from './nodes'
import { HoverProvider, type HighlightSet } from './hover-context'
import { HighlightEdge } from './highlight-edge'
import { ConnectionLine } from './connection-line'
import {
  ConnectionDetailDialog,
  type ConnectionSelection
} from './connection-detail-dialog'
import {
  getPrimaryWallet,
  withDerivedPrimaryWalletFlags
} from './primary-wallet'
import { indexProxyDestinations } from './proxy-destinations'

/** Stable id helpers — used by both nodes and edges so they always agree. */
const walletNodeId = (id: string) => `wallet:${id}`
const addressNodeId = (username: string) => `la:${username}`
const cardNodeId = (id: string) => `card:${id}`
const destinationNodeId = (address: string) =>
  `destination:${encodeURIComponent(address)}`

/** Inverse helpers — extract the model id from a node id, or null if the prefix doesn't match. */
const usernameFromNodeId = (
  nodeId: string | null | undefined
): string | null =>
  nodeId && nodeId.startsWith('la:') ? nodeId.slice('la:'.length) : null
const walletIdFromNodeId = (
  nodeId: string | null | undefined
): string | null =>
  nodeId && nodeId.startsWith('wallet:') ? nodeId.slice('wallet:'.length) : null
const cardIdFromNodeId = (nodeId: string | null | undefined): string | null =>
  nodeId && nodeId.startsWith('card:') ? nodeId.slice('card:'.length) : null

/**
 * Every wire is the same quiet white line at rest and takes the page tone
 * when its chain is hovered (see `HighlightEdge` + connection-map.css), so
 * colour says "lit", never "what kind". A read-only proxy route is told
 * apart by shape instead: a static dotted line.
 */
const PROXY_EDGE_STYLE = {
  strokeDasharray: '1 6',
  strokeLinecap: 'round'
} as const

/**
 * Edge type registry. Defined at module scope so React Flow sees a stable
 * identity across renders (a fresh object literal each render would trigger
 * the "new nodeTypes / edgeTypes object" warning + extra work).
 */
const edgeTypes = { highlight: HighlightEdge }

/**
 * Three-column connection map: Lightning Addresses on the LEFT, Remote
 * Wallets in the MIDDLE, Cards on the RIGHT. Bezier edges connect the
 * outer columns to the wallets in the middle, so the graph reads as
 * "what LA / card binds to which wallet" at a glance without crossing
 * lanes.
 *
 * Interactions today (slice 1 + drag-to-rebind for LAs):
 *   - Hover a node/edge: dim everything else.
 *   - Drag from an LA handle to a wallet handle: bind (CUSTOM_NWC).
 *   - Drag the wallet end of an LA edge to a different wallet: rebind.
 *   - Drag the wallet end of an LA edge into empty space: disconnect → IDLE.
 *   - Drag a wallet onto a card, or drop a card edge in empty space:
 *     bind or unbind via the owner-scoped wallet-card endpoint.
 *
 * Positions are deterministic (no auto-layout) so the canvas stays stable
 * across re-renders / SSE refreshes — each row computes its y from its
 * index in the source list.
 *
 * Why hover lives in a Context instead of inside the `nodes`/`edges`
 * arrays:
 *   Folding hover state into the arrays gave every node/edge object a new
 *   identity on every mouseEnter/Leave, so React Flow reconciled the
 *   whole graph, the cursor lost its hover target mid-frame, mouseLeave
 *   fired, mouseEnter fired again, and the screen flickered while the
 *   cursor toggled between pointer/arrow. With a Context, only the
 *   individual node/edge components re-render on hover — the arrays
 *   handed to React Flow stay reference-stable across mouse moves.
 *
 *   `isPanning` further silences the hover handlers while the user is
 *   dragging the canvas, since elements sliding under the cursor would
 *   otherwise fire a constant stream of enter/leave events.
 */
function ConnectionMapInner() {
  const { data: settings } = useSettings()
  const {
    data: wallets,
    loading: walletsLoading,
    error: walletsError,
    refetch: refetchWallets
  } = useRemoteWallets()
  const {
    data: addresses,
    loading: addressesLoading,
    error: addressesError,
    refetch: refetchAddresses
  } = useMyAddresses()
  // The page is reachable by EVERY authenticated role (the admin layout only
  // gates on auth, not role). All three sources are per-caller, so they're
  // fine for anyone: `/api/remote-wallets`, `/api/wallet/addresses`, and
  // `/api/wallet/cards` — the last returns only the cards paired to the
  // logged-in account, so even an admin sees just their own here (and there's
  // no client-side pubkey matching that could hide a freshly paired card).
  const {
    data: cards,
    loading: cardsLoading,
    error: cardsError,
    refetch: refetchCards
  } = useMyCards()
  const {
    data: forwardingMap,
    loading: forwardingLoading,
    error: forwardingError,
    refetch: refetchForwarding
  } = useRemoteWalletForwardingMap()

  // A column that was never read is missing, not empty.
  const readError =
    (!wallets && walletsError) ||
    (!addresses && addressesError) ||
    (!cards && cardsError) ||
    (!forwardingMap && forwardingError) ||
    null

  const loading =
    walletsLoading || addressesLoading || cardsLoading || forwardingLoading
  // The canvas mounts once, when every source has answered for the first
  // time. xyflow fits the view a single time, on the first nodes it measures:
  // mounting on the first source to arrive fitted (and centred) that one
  // column and left the others to pop in outside the frame. Latched, so a
  // later refetch never takes the canvas away.
  const [ready, setReady] = useState(false)
  useEffect(() => {
    if (!loading) setReady(true)
  }, [loading])
  const domain = settings?.domain || 'your-domain'
  // When the user has no wallets, offer a one-tap LNCurl wallet (ghost node)
  // — but only if the operator enabled the integration, and only once the list
  // of wallets was read.
  const lncurlEnabled = settings?.lncurl_enabled === 'true' && wallets !== null
  const walletList = useMemo(
    () => withDerivedPrimaryWalletFlags(wallets, addresses),
    [wallets, addresses]
  )

  // Hover lives in local state, NOT folded into the nodes/edges arrays.
  // Hovering a node highlights its edges + the nodes on the other end;
  // hovering an edge highlights its two endpoints. The HoverProvider
  // exposes the resulting set to the node + edge components, which render
  // their own dim state — so the arrays handed to ReactFlow stay stable.
  const [hovered, setHovered] = useState<{
    kind: 'node' | 'edge'
    id: string
  } | null>(null)

  // While the user is panning the canvas OR dragging a handle to create /
  // reconnect an edge, suppress hover updates. Without these gates, every
  // element passing under the cursor fires mouseEnter/Leave, which churns
  // the highlight set and visually competes with the drag.
  const [isPanning, setIsPanning] = useState(false)
  const [isConnecting, setIsConnecting] = useState(false)

  // Clicking a node opens its detail dialog (the shared
  // ConnectionDetailDialog). We track the selection by kind + raw id (no
  // node-id prefix) so the bodies can look the entity up in the local
  // lists without re-parsing prefixes themselves.
  const [selected, setSelected] = useState<ConnectionSelection>(null)

  // `onReconnect` and `onReconnectEnd` cooperate via this ref to detect
  // "edge dragged off into empty space" (the official xyflow pattern, see
  // https://reactflow.dev/learn/advanced-use/delete-edges-on-drop). The
  // ref starts at true so a fresh drag that never lands anywhere ends up
  // calling the disconnect path.
  const edgeReconnectSuccessful = useRef(true)

  const { updateAddress } = useAddressMutations()
  const { setCardWallet } = useMyCardMutations()

  /** Primary-address wallet, highlighted in the canvas. */
  const defaultWallet = useMemo(
    () => getPrimaryWallet(walletList, addresses),
    [walletList, addresses]
  )

  const { nodes: computedNodes, edges: computedEdges } = useMemo(
    () =>
      buildGraph({
        wallets: walletList,
        addresses,
        cards,
        forwardingActions: forwardingMap?.actions ?? null,
        defaultWallet,
        domain,
        lncurlEnabled
      }),
    [
      walletList,
      addresses,
      cards,
      forwardingMap?.actions,
      defaultWallet,
      domain,
      lncurlEnabled
    ]
  )

  // ReactFlow needs to OWN the node/edge state (via these hooks) rather than
  // being fully controlled off the `buildGraph` memo. Fully-controlled mode
  // without `onNodesChange` can't persist each node's *measured* dimensions —
  // so when a data refetch (e.g. an SSE `cards:updated` after a drag-rebind)
  // hands ReactFlow a brand-new `nodes` array, the fresh objects arrive
  // unmeasured and every edge loses its handle anchoring and disappears until
  // a full reload. Owning the state + re-applying the freshly computed graph
  // while carrying the measured dimensions forward keeps the edges anchored.
  const [nodes, setNodes, onNodesChange] = useNodesState(computedNodes)
  const [edges, setEdges, onEdgesChange] = useEdgesState(computedEdges)

  useEffect(() => {
    setNodes(prev => {
      const prevById = new Map(prev.map(n => [n.id, n]))
      return computedNodes.map(n => {
        const old = prevById.get(n.id)
        // Carry xyflow's measured size (+ width/height) forward by id so the
        // replacement nodes can anchor their handles immediately.
        return old?.measured
          ? {
              ...n,
              measured: old.measured,
              width: old.width,
              height: old.height
            }
          : n
      })
    })
  }, [computedNodes, setNodes])

  useEffect(() => {
    setEdges(computedEdges)
  }, [computedEdges, setEdges])

  // Compute the highlight set. When nothing is hovered, everything renders
  // at full opacity (no dimming).
  const highlight = useMemo(
    () => computeHighlight(hovered, edges),
    [hovered, edges]
  )

  // The edge directly under the cursor (vs. merely highlighted as part
  // of a hovered node's component) — drives the per-edge tooltip.
  const activeEdgeId = hovered?.kind === 'edge' ? hovered.id : null
  const walletDestinationFocus =
    hovered?.kind === 'node' && hovered.id.startsWith('wallet:')

  // Memoise the context value so consumers only re-render when `highlight`
  // or `activeEdgeId` actually changes — not on every render of this
  // component (e.g. while `isPanning` flips during a drag).
  const hoverValue = useMemo(
    () => ({ highlight, activeEdgeId, walletDestinationFocus }),
    [highlight, activeEdgeId, walletDestinationFocus]
  )

  // ── Lightning Address ↔ Wallet rebinding ─────────────────────────────────
  // Only LA edges are interactive here. Card edges are inert (their handle
  // is `isConnectable={false}` in nodes.tsx). The shape of an LA edge id is
  // `e:la:<username>-><walletId>` (CUSTOM_NWC) or
  // parse the edge id — we derive `username` from `edge.source` and the
  // wallet from `edge.target` (or `newConnection.target` on reconnect),
  // which is the same data Prisma sees.
  //
  // Three flows, all backed by the same `PUT /api/wallet/addresses/:username`
  // endpoint, which emits `addresses:updated` over SSE so the underlying
  // `useMyAddresses` (and thus `nodes`/`edges`) refresh automatically:
  //   - CONNECT     : LA had no edge → drag from LA handle to a wallet handle
  //                   → `mode: CUSTOM_NWC, remoteWalletId: <walletId>`.
  //   - REBIND      : LA already had an edge → drag the wallet-side endpoint
  //                   to a different wallet → same CUSTOM_NWC payload, new id.
  //   - DISCONNECT  : LA already had an edge → drag the wallet-side endpoint
  //                   into empty space → `mode: IDLE` (wipes redirect +
  //                   remoteWalletId server-side).
  //
  // Optimistic UI is deliberately skipped — the round-trip is fast and the
  // SSE refresh keeps the source of truth on the server, which avoids the
  // "edge briefly snaps to two places" flicker we'd see if we mutated the
  // local nodes/edges array and then re-derived from a new fetch.

  const bindAddressToWallet = useCallback(
    async (username: string, walletId: string) => {
      const current = addresses?.find(addr => addr.username === username)
      if (
        current?.mode === 'CUSTOM_NWC' &&
        current.remoteWalletId === walletId
      ) {
        toast.info(`${username} is already bound to that wallet`)
        return
      }

      try {
        const updated = await updateAddress(username, {
          mode: 'CUSTOM_NWC',
          remoteWalletId: walletId
        })
        if (
          updated.mode !== 'CUSTOM_NWC' ||
          updated.remoteWalletId !== walletId
        ) {
          throw new Error('Wallet binding did not change')
        }
        toast.success(`${username} bound to wallet`)
      } catch (err) {
        const msg =
          err instanceof Error ? err.message : 'Could not bind address'
        toast.error(msg)
      }
    },
    [addresses, updateAddress]
  )

  const disconnectAddress = useCallback(
    async (username: string) => {
      try {
        await updateAddress(username, { mode: 'IDLE' })
        toast.success(`${username} disconnected`)
      } catch (err) {
        const msg =
          err instanceof Error ? err.message : 'Could not disconnect address'
        toast.error(msg)
      }
    },
    [updateAddress]
  )

  const bindCardToWallet = useCallback(
    async (cardId: string, walletId: string) => {
      try {
        await setCardWallet(cardId, walletId)
        toast.success('Card bound to wallet')
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Could not bind card'
        toast.error(msg)
      }
    },
    [setCardWallet]
  )

  const disconnectCard = useCallback(
    async (cardId: string) => {
      try {
        await setCardWallet(cardId, null)
        toast.success('Card unbound')
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Could not unbind card'
        toast.error(msg)
      }
    },
    [setCardWallet]
  )

  const handleConnectStart = useCallback(() => setIsConnecting(true), [])
  const handleConnectEnd = useCallback(() => setIsConnecting(false), [])

  // New edge created by dragging from a source handle onto a target handle.
  // Two valid shapes:
  //   - LA source → wallet target (`from-la`): bind LA to wallet.
  //   - Wallet source (`to-card`) → card target: bind card to wallet.
  // `isValidConnection` already rejects anything else before we get here,
  // but we re-check the prefixes so a future handle id rename doesn't
  // silently break the dispatch.
  const handleConnect = useCallback(
    (connection: Connection) => {
      const sourceLa = usernameFromNodeId(connection.source)
      const sourceWallet = walletIdFromNodeId(connection.source)
      if (sourceLa) {
        const walletId = walletIdFromNodeId(connection.target)
        if (walletId) bindAddressToWallet(sourceLa, walletId)
        return
      }
      if (sourceWallet) {
        const cardId = cardIdFromNodeId(connection.target)
        if (cardId) bindCardToWallet(cardId, sourceWallet)
      }
    },
    [bindAddressToWallet, bindCardToWallet]
  )

  const handleReconnectStart = useCallback(() => {
    edgeReconnectSuccessful.current = false
    setIsConnecting(true)
  }, [])

  // Existing edge dragged onto a new handle. Which model row we PATCH
  // depends on which END of the edge moved:
  //
  //   LA edge (la:* → wallet:*), reconnectable on the wallet end:
  //     · target moved (wallet end): newConnection.source is still the
  //       original LA → rebind that LA to the new wallet.
  //     · source moved (LA end): not supported. The LA source handle still
  //       creates fresh connections, but the existing edge itself should not
  //       be reconnected from that end; otherwise a source-end drag can look
  //       like a wallet change while still reporting the old wallet.
  //
  //   Card edge (wallet:* → card:*): target = card (fixed), source =
  //     wallet (new) → rebind that card to the new wallet.
  const handleReconnect = useCallback(
    (oldEdge: Edge, newConnection: Connection) => {
      edgeReconnectSuccessful.current = true

      const oldLaUser = usernameFromNodeId(oldEdge.source)
      if (oldLaUser) {
        const walletId = walletIdFromNodeId(newConnection.target)
        if (!walletId) return
        const newLaUser = usernameFromNodeId(newConnection.source)
        if (newLaUser && newLaUser !== oldLaUser) {
          // Source end moved to a different LA → move the binding.
          bindAddressToWallet(newLaUser, walletId)
          disconnectAddress(oldLaUser)
        } else {
          // Target end moved (or dropped back on the same LA) → rebind
          // this LA to whatever wallet it now points at.
          bindAddressToWallet(oldLaUser, walletId)
        }
        return
      }

      const cardId = cardIdFromNodeId(oldEdge.target)
      if (cardId) {
        const walletId = walletIdFromNodeId(newConnection.source)
        if (walletId) bindCardToWallet(cardId, walletId)
      }
    },
    [bindAddressToWallet, disconnectAddress, bindCardToWallet]
  )

  // Edge dropped on empty space: disconnect. The ref pattern means we land
  // here only when `handleReconnect` did NOT run for the same drag. We
  // detect which edge family this is by which prefix the endpoints carry.
  const handleReconnectEnd = useCallback(
    (
      _event: MouseEvent | TouchEvent,
      edge: Edge,
      _handleType: HandleType,
      drop?: FinalConnectionState
    ) => {
      setIsConnecting(false)
      // Released on a dot that cannot take the wire: a missed drop, not a wish
      // to disconnect.
      if (drop?.toHandle || edgeReconnectSuccessful.current) {
        edgeReconnectSuccessful.current = true
        return
      }
      edgeReconnectSuccessful.current = true
      const username = usernameFromNodeId(edge.source)
      if (username) {
        disconnectAddress(username)
        return
      }
      const cardId = cardIdFromNodeId(edge.target)
      if (cardId) disconnectCard(cardId)
    },
    [disconnectAddress, disconnectCard]
  )

  // Click on a node body (not a handle drag) opens its detail dialog.
  // Header nodes are skipped — they're decorative column labels.
  const handleNodeClick = useCallback(
    (_event: React.MouseEvent, node: Node) => {
      const username = usernameFromNodeId(node.id)
      if (username) {
        setSelected({ kind: 'la', username })
        return
      }
      const walletId = walletIdFromNodeId(node.id)
      if (walletId) {
        setSelected({ kind: 'wallet', id: walletId })
        return
      }
      const cardId = cardIdFromNodeId(node.id)
      if (cardId) {
        setSelected({ kind: 'card', id: cardId })
      }
      // Header nodes (id="header:*") fall through and do nothing.
    },
    []
  )

  // Reject invalid drops while the user is dragging — xyflow paints the
  // ghost edge red so the affordance reads as "this won't work" before
  // release. Two valid shapes match the two edge families:
  //   1. LA SOURCE → wallet TARGET, targetHandle `from-la` (LA→wallet).
  //   2. Wallet SOURCE → card TARGET, sourceHandle `to-card` (wallet→card).
  // Anything else (wrong direction, wrong handle on the wallet, etc.) is
  // rejected so partial-typing the wrong handle is impossible.
  const isValidConnection = useCallback((connection: Connection | Edge) => {
    const sourceLa = !!connection.source?.startsWith('la:')
    const sourceWallet = !!connection.source?.startsWith('wallet:')
    const targetWallet = !!connection.target?.startsWith('wallet:')
    const targetCard = !!connection.target?.startsWith('card:')

    if (sourceLa && targetWallet) {
      if (connection.targetHandle && connection.targetHandle !== 'from-la')
        return false
      return true
    }
    if (sourceWallet && targetCard) {
      if (connection.sourceHandle && connection.sourceHandle !== 'to-card')
        return false
      return true
    }
    return false
  }, [])

  if (!ready) {
    return (
      <div className="flex h-full items-center justify-center">
        <Spinner size={24} className="text-muted-foreground" />
      </div>
    )
  }

  return (
    <HoverProvider value={hoverValue}>
      <div className="h-full">
        <ReactFlow
          nodes={nodes}
          edges={edges}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          nodeTypes={nodeTypes}
          edgeTypes={edgeTypes}
          // The app shell is always dark, so we hardcode dark here too.
          // This flips xyflow's internal CSS vars to their dark values;
          // `connection-map.css` then maps the ones we show (canvas,
          // wires, handles, controls) onto the brand tokens.
          forceColorMode="dark"
          fitView
          // A fixed 24px margin, not a share of the viewport: the three
          // columns are 980px wide, so the narrowest desktop canvas still
          // shows them at (almost) 100% instead of shrinking the type.
          fitViewOptions={{ padding: '24px', maxZoom: 1 }}
          // Layout stays fixed (positions are deterministic) but handles
          // are interactive so users can connect / rebind / disconnect LA
          // edges. Card handles opt out via `isConnectable={false}` in
          // nodes.tsx.
          nodesDraggable={false}
          nodesConnectable
          edgesFocusable={false}
          elementsSelectable={false}
          proOptions={{ hideAttribution: true }}
          // Custom in-flight connection line: a bezier preview that
          // matches the resting edges, in the page tone (danger on an
          // invalid drop), with marching dashes + dots on both ends so the
          // wire reads as live while the user drags it (see
          // ./connection-line.tsx).
          connectionLineComponent={ConnectionLine}
          isValidConnection={isValidConnection}
          onNodeClick={handleNodeClick}
          onConnect={handleConnect}
          onConnectStart={handleConnectStart}
          onConnectEnd={handleConnectEnd}
          onReconnect={handleReconnect}
          onReconnectStart={handleReconnectStart}
          onReconnectEnd={handleReconnectEnd}
          onMoveStart={() => setIsPanning(true)}
          onMoveEnd={() => setIsPanning(false)}
          onNodeMouseEnter={(_, n) => {
            if (!isPanning && !isConnecting)
              setHovered({ kind: 'node', id: n.id })
          }}
          onNodeMouseLeave={() => {
            if (!isPanning && !isConnecting) setHovered(null)
          }}
          onEdgeMouseEnter={(_, e) => {
            if (!isPanning && !isConnecting)
              setHovered({ kind: 'edge', id: e.id })
          }}
          onEdgeMouseLeave={() => {
            if (!isPanning && !isConnecting) setHovered(null)
          }}
        >
          {/* Transparent, so the admin shell's light shows through; the
              dots only give the pan something to move against. */}
          <Background gap={24} size={1} />
          <Controls position="bottom-right" showInteractive={false} />
          {readError && !loading ? (
            <Panel position="top-center">
              <EndpointError
                error={readError}
                label="Part of your account could not be read"
                onRetry={() => {
                  void refetchWallets()
                  void refetchAddresses()
                  void refetchCards()
                  void refetchForwarding()
                }}
              />
            </Panel>
          ) : nodes.length === 0 && !loading ? (
            <Panel position="top-center">
              <div className="lw-card mt-16 flex max-w-xs animate-fade flex-col items-center gap-3 rounded-2xl px-6 py-7 text-center">
                <span className="grid size-11 place-items-center rounded-full bg-white/8 text-muted-foreground">
                  <Waypoints className="size-5" />
                </span>
                <p className="text-[15px] font-semibold">Nothing here yet.</p>
                <p className="text-sm text-muted-foreground">
                  Add a wallet, an address or a card and it shows up on the map.
                </p>
              </div>
            </Panel>
          ) : (
            <Panel position="bottom-left">
              <p className="flex items-center gap-2 text-xs text-subtle">
                <MousePointerClick className="size-3.5 shrink-0" />
                Drag a dot to bind. Drop a wire on empty space to unbind.
              </p>
            </Panel>
          )}
        </ReactFlow>

        <ConnectionDetailDialog
          selected={selected}
          onSelect={setSelected}
          addresses={addresses}
          cards={cards}
          wallets={walletList}
          domain={domain}
        />
      </div>
    </HoverProvider>
  )
}

/** Public wrapper — `ReactFlowProvider` is required for internal hooks. */
export function ConnectionMap() {
  return (
    <ReactFlowProvider>
      <ConnectionMapInner />
    </ReactFlowProvider>
  )
}

// ── Graph construction ──────────────────────────────────────────────────────

interface BuildGraphInput {
  wallets: RemoteWalletData[] | null
  addresses: WalletAddress[] | null
  cards: CardData[] | null
  forwardingActions: RemoteWalletForwardingMapAction[] | null
  defaultWallet: RemoteWalletData | null
  domain: string
  /** When the wallet column is empty, render a ghost LNCurl create-CTA node. */
  lncurlEnabled: boolean
}

interface BuiltGraph {
  nodes: Node[]
  edges: Edge[]
}

/**
 * Deterministic positions, one column per model:
 *   - LEFT   (`addressX`): Lightning Addresses header + LA nodes.
 *   - MIDDLE (`walletX`) : Remote Wallets header + wallet nodes.
 *   - RIGHT  (`cardX`)   : Cards header + card nodes.
 * Each column stacks from `topY` downward by `rowGap`, so the y of any
 * row is purely a function of its index in its source list — no
 * auto-layout, stable across re-renders.
 *
 * Edge handle ids must match `nodes.tsx`. The two edge families flow in
 * opposite directions so the dragged end is always a SOURCE handle:
 *   - LA edge:   LA     `out`    (right) → Wallet `from-la` (left)
 *   - Card edge: Wallet `to-card`(right) → Card   `in`      (left)
 */
export function buildGraph({
  wallets,
  addresses,
  cards,
  forwardingActions,
  defaultWallet,
  domain,
  lncurlEnabled
}: BuildGraphInput): BuiltGraph {
  const { addressX, walletX, cardX, headerGap, rowGap, cardRowGap, topY } =
    NODE_LAYOUT
  const nodes: Node[] = []
  const edges: Edge[] = []
  const proxyActionByWallet = new Map(
    (forwardingActions ?? []).map(action => [action.walletId, action])
  )
  const proxyDestinations = indexProxyDestinations(addresses, forwardingActions)

  // ── Column 1 (left): Lightning Addresses ────────────────────────────────
  let y = topY
  if (addresses && addresses.length > 0) {
    nodes.push({
      id: 'header:addresses',
      type: 'header',
      position: { x: addressX, y },
      data: { label: 'Lightning addresses' },
      draggable: false,
      selectable: false
    })
    y += headerGap
    for (const addr of addresses) {
      nodes.push({
        id: addressNodeId(addr.username),
        type: 'lightning-address',
        position: { x: addressX, y },
        data: {
          username: addr.username,
          domain,
          mode: addr.mode,
          isPrimary: addr.isPrimary
        }
      })
      y += rowGap
    }
  }

  // ── Column 2 (middle): Remote Wallets ───────────────────────────────────
  y = topY
  if (wallets && wallets.length > 0) {
    nodes.push({
      id: 'header:wallets',
      type: 'header',
      position: { x: walletX, y },
      data: { label: 'Remote wallets' },
      draggable: false,
      selectable: false
    })
    y += headerGap
    for (const w of wallets) {
      const proxyAction = proxyActionByWallet.get(w.id)
      nodes.push({
        id: walletNodeId(w.id),
        type: 'remote-wallet',
        position: { x: walletX, y },
        data: {
          // `walletId` (without the "wallet:" prefix) is what the live
          // balance hook inside RemoteWalletNode needs — we pass it
          // explicitly rather than re-parsing the node id at render time.
          walletId: w.id,
          name: w.name,
          type: w.type,
          status: w.status,
          isDefault: w.isDefault,
          isProxy: Boolean(proxyAction),
          proxyEnabled: proxyAction?.enabled ?? false
        }
      })
      y += rowGap
    }
  } else if (lncurlEnabled) {
    // No wallets yet — offer a one-tap LNCurl wallet in the wallet column.
    // The `ghost:` prefix doesn't match any node-id parser, so clicking the
    // node body is inert (the button inside owns the action).
    nodes.push({
      id: 'header:wallets',
      type: 'header',
      position: { x: walletX, y },
      data: { label: 'Remote wallets' },
      draggable: false,
      selectable: false
    })
    y += headerGap
    nodes.push({
      id: 'ghost:wallet',
      type: 'ghost-wallet',
      position: { x: walletX, y },
      data: {},
      draggable: false,
      selectable: false
    })
  }

  // ── Column 3 (right): Cards ─────────────────────────────────────────────
  // Card "label" priority: admin-set `title` → bound LA username (paired
  // cards) → `first8...last8` truncation of the card id. The truncation
  // keeps even legacy / orphan rows distinguishable, but a real title is
  // what the admin actually thinks of as the card's name, so it wins.
  y = topY
  if (cards && cards.length > 0) {
    nodes.push({
      id: 'header:cards',
      type: 'header',
      position: { x: cardX, y },
      data: { label: 'Cards' },
      draggable: false,
      selectable: false
    })
    // Header → first card uses the shared `headerGap` so the cards-column
    // header lines up with the other columns. Between cards uses the
    // taller `cardRowGap` so the full-width design previews don't stack
    // into each other.
    y += headerGap
    for (const card of cards) {
      nodes.push({
        id: cardNodeId(card.id),
        type: 'card',
        position: { x: cardX, y },
        data: {
          label:
            card.title ??
            card.lightningAddress?.username ??
            truncateHex(card.id),
          designName: card.design?.description ?? null,
          designImage: card.design?.image ?? null,
          // "Paired" === linked to a user (the card has an owner), never
          // "has an NFC chip". Matches the userId-based semantics used by the
          // counts + /api/cards `paired` filter.
          paired: !!card.lightningAddress
        }
      })
      y += cardRowGap
    }
  }

  // ── Column 3b (below Cards): Proxied destinations ─────────────────────
  // This section exists only when at least one Lightning Address proxy or
  // RemoteWallet forwarding plan uses a destination. Addresses are
  // deduplicated by `indexProxyDestinations`, so shared routes render once.
  if (proxyDestinations.length > 0) {
    y = cards && cards.length > 0 ? y + 24 : topY
    nodes.push({
      id: 'header:proxy-destinations',
      type: 'header',
      position: { x: cardX, y },
      data: { label: 'Proxied destinations' },
      draggable: false,
      selectable: false
    })
    y += headerGap
    for (const destination of proxyDestinations) {
      nodes.push({
        id: destinationNodeId(destination.address),
        type: 'proxy-destination',
        position: { x: cardX, y },
        data: {
          address: destination.address,
          sourceCount:
            destination.lightningAddressUsernames.length +
            destination.walletIds.length
        },
        draggable: false
      })
      y += rowGap
    }
  }

  // ── Edges ───────────────────────────────────────────────────────────────
  // All edges use the 'highlight' custom edge type so they can read the
  // current hover from HoverContext and dim themselves locally — no
  // rebuilding of the edges array required.
  //
  // `reconnectable` per-edge:
  //   - LA edges: 'target' — only the wallet end of the existing edge is
  //     draggable. The LA output handle remains connectable for creating a
  //     new bind, but the existing edge's source endpoint is intentionally
  //     inert so a wallet rebind cannot resolve back to the old wallet while
  //     still showing a success toast.
  //   - Card edges: 'source' — drag the wallet end (which IS the source
  //     since the edge points wallet → card) to rebind / disconnect.
  //     The card end stays put.
  //
  // Address bindings:
  //   CUSTOM_NWC   → solid edge to the address's bound wallet.
  //   IDLE / ALIAS → no edge (no wallet involved).
  for (const addr of addresses ?? []) {
    if (addr.mode === 'CUSTOM_NWC' && addr.remoteWalletId) {
      edges.push({
        id: `e:la:${addr.username}->${addr.remoteWalletId}`,
        type: 'highlight',
        source: addressNodeId(addr.username),
        sourceHandle: 'out',
        target: walletNodeId(addr.remoteWalletId),
        targetHandle: 'from-la',
        reconnectable: 'target',
        data: {
          tooltipTitle: 'CUSTOM_NWC',
          tooltipHint: 'Bound to this specific wallet'
        }
      })
    }
  }

  // Card bindings: edge flows wallet → card (the wallet "owns" the card
  // visually) so the wallet's right dot can initiate a drag. The
  // underlying API still sets `card.remoteWalletId = wallet.id` — the
  // edge direction is purely a UX choice.
  for (const card of cards ?? []) {
    if (!card.remoteWalletId) continue
    edges.push({
      id: `e:card:${card.remoteWalletId}->${card.id}`,
      type: 'highlight',
      source: walletNodeId(card.remoteWalletId),
      sourceHandle: 'to-card',
      target: cardNodeId(card.id),
      targetHandle: 'in',
      reconnectable: 'source',
      data: {
        tooltipTitle: 'CARD',
        tooltipHint: 'Card spends from this wallet'
      }
    })
  }

  // Proxy routes are read-only graph edges. A global address proxy flows
  // directly from its Lightning Address; a user-owned forwarding plan flows
  // from its RemoteWallet. Both converge on the same deduplicated destination.
  for (const destination of proxyDestinations) {
    const target = destinationNodeId(destination.address)
    for (const username of destination.lightningAddressUsernames) {
      edges.push({
        id: `e:proxy-address:${username}->${encodeURIComponent(destination.address)}`,
        type: 'highlight',
        source: addressNodeId(username),
        sourceHandle: 'out',
        target,
        targetHandle: 'in',
        reconnectable: false,
        data: {
          tooltipTitle: 'DEFERRED PROXY',
          tooltipHint: `Forwards to ${destination.address}`
        },
        style: PROXY_EDGE_STYLE
      })
    }
    for (const walletId of destination.walletIds) {
      edges.push({
        id: `e:proxy-wallet:${walletId}->${encodeURIComponent(destination.address)}`,
        type: 'highlight',
        source: walletNodeId(walletId),
        sourceHandle: 'to-card',
        target,
        targetHandle: 'in',
        reconnectable: false,
        data: {
          tooltipTitle: 'WALLET FORWARDING',
          tooltipHint: `Distributes receipts to ${destination.address}`
        },
        style: PROXY_EDGE_STYLE
      })
    }
  }

  return { nodes, edges }
}

// ── Hover highlighting ────────────────────────────────────────────────────

/**
 * Walks the WHOLE connected component the hovered node/edge belongs to,
 * not just its immediate neighbours. That way hovering a Lightning
 * Address spotlights the LA → its wallet → every card bound to that
 * wallet (and vice versa from any of those), so the user sees the full
 * chain a payment can traverse in one glance.
 *
 * Implementation: BFS over the edge list with a frontier queue. The
 * graph is small (handful of nodes, dozen-ish edges in practice), so
 * we re-scan all edges per frontier pop instead of pre-building an
 * adjacency map — easier to follow and not a perf concern.
 */
export function computeHighlight(
  hovered: { kind: 'node' | 'edge'; id: string } | null,
  edges: Edge[]
): HighlightSet | null {
  if (!hovered) return null

  const keptNodes = new Set<string>()
  const keptEdges = new Set<string>()
  const frontier: string[] = []
  const walletDestinationFocus =
    hovered.kind === 'node' && hovered.id.startsWith('wallet:')

  // A destination can be shared by several forwarding plans, while each of
  // those wallets can also point at other destinations. A generic connected-
  // component walk would therefore leak through wallet -> other destination
  // -> other wallet and make unrelated routes look active. For destination
  // hover, follow only the proxy edges that terminate at the selected node.
  // This gives the operator the exact reverse route: destination <- every
  // RemoteWallet / Lightning Address that actually forwards to it.
  if (hovered.kind === 'node' && hovered.id.startsWith('destination:')) {
    keptNodes.add(hovered.id)
    for (const edge of edges) {
      if (edge.target !== hovered.id || !edge.id.startsWith('e:proxy-'))
        continue
      keptEdges.add(edge.id)
      keptNodes.add(edge.source)
    }
    return { nodes: keptNodes, edges: keptEdges }
  }

  // Seed the BFS depending on what's hovered.
  if (hovered.kind === 'node') {
    keptNodes.add(hovered.id)
    frontier.push(hovered.id)
  } else {
    const e = edges.find(edge => edge.id === hovered.id)
    if (e) {
      keptEdges.add(e.id)
      keptNodes.add(e.source)
      keptNodes.add(e.target)
      frontier.push(e.source, e.target)
    }
  }

  // Expand: for each node in the frontier, pull in every edge that
  // touches it + the node on the other side, then queue that node for
  // its own expansion. Stops naturally when nothing new is discovered.
  while (frontier.length > 0) {
    const node = frontier.shift() as string
    // A destination is the end of a wallet forwarding route. Do not traverse
    // through a shared destination into other wallets while focusing one
    // RemoteWallet, otherwise unrelated plans become part of the highlight.
    if (walletDestinationFocus && node.startsWith('destination:')) continue
    for (const e of edges) {
      if (e.source !== node && e.target !== node) continue
      if (keptEdges.has(e.id)) continue
      keptEdges.add(e.id)
      const other = e.source === node ? e.target : e.source
      if (!keptNodes.has(other)) {
        keptNodes.add(other)
        frontier.push(other)
      }
    }
  }

  return { nodes: keptNodes, edges: keptEdges }
}
