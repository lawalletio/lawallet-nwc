'use client'

import React from 'react'
import { getBezierPath, type ConnectionLineComponentProps } from '@xyflow/react'

/**
 * The wire takes the light step of the page tone, the same colour a lit
 * edge has once it lands (see `HighlightEdge`). A rejected drop turns it to
 * the danger colour and adds a cross at the cursor, so the state never
 * rests on colour alone.
 */
const TONE = 'var(--lw-tone-light)'
const INVALID = 'var(--lw-color-danger)'

/**
 * Custom connection line — the wire React Flow draws WHILE the user is
 * dragging from a handle, before they release on a target.
 *
 * Why a custom component instead of the default line:
 *  - Bezier path via `getBezierPath` so the preview curve matches the
 *    resting `HighlightEdge` shape exactly (the default line is a plain
 *    straight segment, which then "snaps" into a curve on release).
 *  - Colour tracks `connectionStatus`: the tone when hovering a valid
 *    target, danger (plus a cross) when the target is invalid, and a
 *    dimmed tone while floating over empty canvas.
 *  - A filled dot at BOTH ends — the anchored source handle and the
 *    cursor end — so the line reads as a graspable wire whose far end
 *    tracks the pointer. The dashes march (`stroke-dashoffset`, CSS in
 *    connection-map.css) so the wire feels live while it's being drawn.
 */
export function ConnectionLine({
  fromX,
  fromY,
  toX,
  toY,
  fromPosition,
  toPosition,
  connectionStatus
}: ConnectionLineComponentProps) {
  const invalid = connectionStatus === 'invalid'
  const stroke = invalid ? INVALID : TONE
  // Dim while floating over empty space; full strength once we're over
  // a valid (or invalid, which wants to be loud) handle.
  const opacity = connectionStatus == null ? 0.6 : 1

  const [path] = getBezierPath({
    sourceX: fromX,
    sourceY: fromY,
    sourcePosition: fromPosition,
    targetX: toX,
    targetY: toY,
    targetPosition: toPosition
  })

  return (
    <g style={{ opacity }}>
      <path
        d={path}
        fill="none"
        stroke={stroke}
        strokeWidth={2}
        strokeLinecap="round"
        strokeDasharray="4 4"
        className="connection-map-line"
      />
      {/* Anchored end — sits on the source handle. */}
      <circle cx={fromX} cy={fromY} r={3.5} fill={stroke} />
      {/* Cursor end — tracks the pointer; a thin light ring lifts it off
          the dark canvas so it reads as the "live" grab point. */}
      <circle
        cx={toX}
        cy={toY}
        r={invalid ? 7 : 4}
        fill={stroke}
        stroke="white"
        strokeWidth={1}
      />
      {invalid && (
        <path
          d={`M${toX - 2.5} ${toY - 2.5}l5 5m0 -5l-5 5`}
          fill="none"
          stroke="white"
          strokeWidth={1.5}
          strokeLinecap="round"
        />
      )}
    </g>
  )
}
