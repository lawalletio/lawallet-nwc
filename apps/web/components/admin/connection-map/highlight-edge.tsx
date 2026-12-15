'use client'

import React from 'react'
import {
  BaseEdge,
  EdgeLabelRenderer,
  getBezierPath,
  type EdgeProps
} from '@xyflow/react'
import { useHover } from './hover-context'

/** Shape of the `data` we attach to edges in `buildGraph`. */
interface HighlightEdgeData {
  /** Tooltip headline — the binding type, e.g. `CUSTOM_NWC`. */
  tooltipTitle?: string
  /** One-line plain-language explanation shown under the title. */
  tooltipHint?: string
}

/**
 * Default-shaped bezier edge that dims itself when something *else* is
 * hovered. Lives in this component (not in the edge object) so the
 * `edges` array passed to `<ReactFlow>` can stay stable — only this
 * component re-renders on hover changes, no full graph reconciliation.
 *
 * Three looks, all from the brand tokens (see connection-map.css):
 *   - resting : a quiet wire, white at 14% (`--xy-edge-stroke`).
 *   - lit     : part of the hovered chain. The wire takes the light step of
 *               the page tone and a thin second path carries light along it,
 *               source to target (`stroke-dashoffset`, the only loop on the
 *               canvas, and only while something is hovered).
 *   - dimmed  : something else is hovered. Opacity only.
 *
 * When the cursor is DIRECTLY over this edge (tracked via
 * `activeEdgeId` in HoverContext), a small tooltip renders at the edge
 * midpoint explaining the binding type (CUSTOM_NWC / DEFAULT_NWC for
 * address edges, a short label for card edges). We gate on
 * `activeEdgeId` rather than the broader `highlight.edges` set so only
 * the one edge under the pointer is labelled — not every edge in the
 * hovered node's connected component.
 */
export function HighlightEdge({
  id,
  data,
  target,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  style,
  markerEnd
}: EdgeProps) {
  const { highlight, activeEdgeId, walletDestinationFocus } = useHover()
  const active = !highlight || highlight.edges.has(id)
  const lit = !!highlight && active
  const showTooltip = activeEdgeId === id
  const hideUnrelatedDestinationEdge =
    walletDestinationFocus && !active && target.startsWith('destination:')

  const [path, labelX, labelY] = getBezierPath({
    sourceX,
    sourceY,
    sourcePosition,
    targetX,
    targetY,
    targetPosition
  })

  const d = (data ?? {}) as HighlightEdgeData

  return (
    <>
      <BaseEdge
        id={id}
        path={path}
        className="connection-map-edge"
        style={{
          ...style,
          opacity: hideUnrelatedDestinationEdge ? 0 : active ? 1 : 0.3,
          ...(lit && { stroke: 'var(--lw-tone-light)', strokeWidth: 2.5 })
        }}
        markerEnd={markerEnd}
      />
      {lit && <path d={path} className="connection-map-flow" />}
      {showTooltip && d.tooltipTitle && (
        <EdgeLabelRenderer>
          <div
            // `nodrag nopan` keeps a pointer over the label from
            // panning the canvas. Positioned just above the bezier
            // midpoint (labelX/Y are canvas coords), so the lit wire
            // stays visible under it. `pointer-events-none` so the label never
            // steals the hover from the edge beneath it (which would
            // flicker the tooltip on/off). The kit's tooltip: Paper with
            // Night text, no rim, no shadow; opacity-only entrance so it
            // never fights the positioning transform.
            className="nodrag nopan pointer-events-none absolute z-10 animate-fade rounded-[calc(9px*var(--lw-round))] bg-lw-paper px-2.5 py-1.5 text-center text-lw-night"
            style={{
              transform: `translate(-50%, calc(-100% - 12px)) translate(${labelX}px, ${labelY}px)`
            }}
          >
            <div className="lw-label text-[10px] text-lw-night">
              {d.tooltipTitle}
            </div>
            {d.tooltipHint && (
              <div className="mt-1 text-[11.5px] font-medium leading-tight text-lw-night/70">
                {d.tooltipHint}
              </div>
            )}
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  )
}
