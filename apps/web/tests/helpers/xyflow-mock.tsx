import { useState, type ComponentType, type ReactNode } from 'react'
import type { Edge, Node, ReactFlowProps } from '@xyflow/react'

/**
 * Stand-in for `@xyflow/react`, which needs real layout to draw anything:
 *
 *   vi.mock('@xyflow/react', async () =>
 *     (await import('@/tests/helpers/xyflow-mock')).xyflowMock()
 *   )
 *
 * `<ReactFlow>` renders every node and edge through the app's own
 * `nodeTypes` / `edgeTypes`, so their content is on screen, and keeps the
 * props it was handed in `flow.props`: a test reads the graph from there
 * (`flow.props.nodes`, `.edges`) and plays a drag by calling the handler the
 * library would have called (`flow.props.onConnect(...)`).
 */
export const flow: { props: ReactFlowProps | null } = { props: null }

/** The props of the mounted canvas; throws when it is not mounted. */
export function canvas(): ReactFlowProps {
  if (!flow.props) throw new Error('The canvas is not mounted')
  return flow.props
}

type AnyComponent = ComponentType<Record<string, unknown>>

function ReactFlow(props: ReactFlowProps) {
  // eslint-disable-next-line react-hooks/immutability -- a test reads it back
  flow.props = props
  const nodeTypes = props.nodeTypes as unknown as Record<string, AnyComponent>
  const edgeTypes = props.edgeTypes as unknown as Record<string, AnyComponent>
  return (
    <div>
      {(props.nodes ?? []).map((node: Node) => {
        const NodeType = nodeTypes[node.type!]
        return (
          <div
            key={node.id}
            data-testid={node.id}
            onClick={event => props.onNodeClick?.(event, node)}
          >
            <NodeType id={node.id} data={node.data} />
          </div>
        )
      })}
      {(props.edges ?? []).map((edge: Edge) => {
        const EdgeType = edgeTypes[edge.type!]
        return (
          <EdgeType
            key={edge.id}
            id={edge.id}
            data={edge.data}
            source={edge.source}
            target={edge.target}
            style={edge.style}
          />
        )
      })}
      {props.children}
    </div>
  )
}

function useListState<T>(initial: T[]) {
  const [items, setItems] = useState(initial)
  return [items, setItems, () => {}] as const
}

export function xyflowMock() {
  return {
    ReactFlow,
    ReactFlowProvider: ({ children }: { children: ReactNode }) => (
      <>{children}</>
    ),
    Background: () => null,
    Controls: () => null,
    Panel: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    Handle: () => null,
    Position: { Left: 'left', Right: 'right', Top: 'top', Bottom: 'bottom' },
    useNodesState: useListState,
    useEdgesState: useListState,
    // The wire itself: its inline style is how an edge dims or lights up.
    BaseEdge: ({ id, style }: { id: string; style?: React.CSSProperties }) => (
      <span data-testid={`wire:${id}`} style={style} />
    ),
    EdgeLabelRenderer: ({ children }: { children: ReactNode }) => (
      <>{children}</>
    ),
    getBezierPath: () => ['M0 0', 50, 60]
  }
}
