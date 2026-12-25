import type { ComponentType } from 'react'
import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@xyflow/react', async () =>
  (await import('@/tests/helpers/xyflow-mock')).xyflowMock()
)

import { HighlightEdge } from '@/components/admin/connection-map/highlight-edge'
import {
  HoverProvider,
  type HoverContextValue
} from '@/components/admin/connection-map/hover-context'

const ID = 'e:la:alice->w1'
const Edge = HighlightEdge as unknown as ComponentType<Record<string, unknown>>

const NOT_HOVERED: HoverContextValue = {
  highlight: null,
  activeEdgeId: null,
  walletDestinationFocus: false
}
const chain = (...edges: string[]) => ({
  nodes: new Set<string>(),
  edges: new Set(edges)
})

function renderEdge(
  hover: Partial<HoverContextValue>,
  props: Record<string, unknown> = {}
) {
  render(
    <HoverProvider value={{ ...NOT_HOVERED, ...hover }}>
      <Edge
        id={ID}
        target="wallet:w1"
        data={{
          tooltipTitle: 'CUSTOM_NWC',
          tooltipHint: 'Bound to this specific wallet'
        }}
        {...props}
      />
    </HoverProvider>
  )
  return screen.getByTestId(`wire:${ID}`)
}

describe('HighlightEdge', () => {
  it('rests at full strength, unlabelled, while nothing is hovered', () => {
    const wire = renderEdge({})

    expect(wire).toHaveStyle({ opacity: '1' })
    expect(wire.style.stroke).toBe('')
    expect(screen.queryByText('CUSTOM_NWC')).toBeNull()
  })

  it('lights up in the page tone as part of the hovered chain, without a label', () => {
    const wire = renderEdge({ highlight: chain(ID) })

    expect(wire).toHaveStyle({ opacity: '1' })
    expect(wire.style.stroke).toBe('var(--lw-tone-light)')
    // Lit by a hovered node: the pointer is not on this wire.
    expect(screen.queryByText('CUSTOM_NWC')).toBeNull()
  })

  it('explains the binding when the pointer is on the wire itself', () => {
    renderEdge({ highlight: chain(ID), activeEdgeId: ID })

    expect(screen.getByText('CUSTOM_NWC')).toBeInTheDocument()
    expect(
      screen.getByText('Bound to this specific wallet')
    ).toBeInTheDocument()
  })

  it('shows a title alone, and nothing for a wire that carries no explanation', () => {
    renderEdge(
      { highlight: chain(ID), activeEdgeId: ID },
      { data: { tooltipTitle: 'CARD' } }
    )
    expect(screen.getByText('CARD')).toBeInTheDocument()
    expect(screen.queryByText('Bound to this specific wallet')).toBeNull()
  })

  it('labels nothing when the hovered wire has no data', () => {
    renderEdge({ highlight: chain(ID), activeEdgeId: ID }, { data: undefined })

    expect(screen.queryByText('CUSTOM_NWC')).toBeNull()
  })

  it('steps back when another chain is hovered', () => {
    const wire = renderEdge({ highlight: chain('e:card:w2->card-9') })

    expect(wire).toHaveStyle({ opacity: '0.3' })
    expect(wire.style.stroke).toBe('')
  })

  it('disappears when it leads to a destination the hovered wallet does not use', () => {
    const wire = renderEdge(
      { highlight: chain('other'), walletDestinationFocus: true },
      { target: 'destination:beta%40example.com' }
    )

    expect(wire).toHaveStyle({ opacity: '0' })
  })

  it('only steps back, and stays visible, when it leads anywhere else', () => {
    const wire = renderEdge({
      highlight: chain('other'),
      walletDestinationFocus: true
    })

    expect(wire).toHaveStyle({ opacity: '0.3' })
  })

  it('keeps the dotted look of a proxy route', () => {
    const wire = renderEdge({}, { style: { strokeDasharray: '1 6' } })

    expect(wire).toHaveStyle({ strokeDasharray: '1 6', opacity: '1' })
  })
})
