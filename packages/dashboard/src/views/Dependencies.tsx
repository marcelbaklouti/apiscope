import { useEffect, useMemo, useState } from 'react'
import { api } from '../lib/api'
import { useDashboardStore } from '../lib/store'
import { formatMilliseconds } from '../lib/format'
import type { DependencyEdge, DependencyGraph, DependencyNode } from '../lib/types'

const ROW_HEIGHT = 32
const COLUMN_PADDING_TOP = 12

const HTTP_EDGE_DASH = '5 3'

function edgeDash(kind: DependencyNode['kind'] | undefined): string | undefined {
  return kind === 'http' ? HTTP_EDGE_DASH : undefined
}

function edgeKey(edge: DependencyEdge): string {
  return `${edge.from}->${edge.to}`
}

export function Dependencies() {
  const [graph, setGraph] = useState<DependencyGraph | null>(null)
  const [hoveredEdgeKey, setHoveredEdgeKey] = useState<string | null>(null)
  const spans = useDashboardStore((state) => state.spans)

  useEffect(() => {
    void api
      .dependencies()
      .then(setGraph)
      .catch(() => setGraph({ nodes: [], edges: [] }))
  }, [spans.length])

  const routeNodes = useMemo(() => graph?.nodes.filter((node) => node.kind === 'route') ?? [], [graph])
  const dependencyNodes = useMemo(() => graph?.nodes.filter((node) => node.kind !== 'route') ?? [], [graph])
  const edges = graph?.edges ?? []

  const maxCount = Math.max(1, ...edges.map((edge) => edge.count))
  const routeIndexById = new Map(routeNodes.map((node, index) => [node.id, index]))
  const dependencyIndexById = new Map(dependencyNodes.map((node, index) => [node.id, index]))
  const svgHeight = Math.max(routeNodes.length, dependencyNodes.length) * ROW_HEIGHT + COLUMN_PADDING_TOP * 2
  const hoveredEdge = edges.find((edge) => edgeKey(edge) === hoveredEdgeKey) ?? null
  const busiestEdge = edges.reduce<DependencyEdge | null>((busiest, edge) => (busiest === null || edge.count > busiest.count ? edge : busiest), null)
  const readoutEdge = hoveredEdge ?? busiestEdge

  if (graph === null) return <p className="ledger-note">Loading the dependency graph.</p>
  if (routeNodes.length === 0) {
    return (
      <div className="state-message">
        <h1 className="verdict-headline">No outgoing calls yet</h1>
        <p className="verdict-lede">As soon as a request queries a database or calls another service, the connection shows up here.</p>
      </div>
    )
  }

  const routeLabel = (id: string) => routeNodes.find((node) => node.id === id)?.label ?? id
  const dependencyLabel = (id: string) => dependencyNodes.find((node) => node.id === id)?.label ?? id

  return (
    <div className="area-stack">
      {readoutEdge !== null && (
        <p className="flame-readout" data-testid={hoveredEdge === null ? undefined : 'dependency-readout'}>
          {hoveredEdge === null && 'Busiest connection: '}
          <span className="path">{routeLabel(readoutEdge.from)}</span> called <span className="path">{dependencyLabel(readoutEdge.to)}</span>{' '}
          <span className="figure">{readoutEdge.count}</span> times; one in twenty calls took longer than <span className="figure">{formatMilliseconds(readoutEdge.p95Ms)}</span>.
        </p>
      )}
      <div className="glass dependency-glass">
        <div className="dependency-columns">
          <div style={{ paddingTop: COLUMN_PADDING_TOP }}>
            {routeNodes.map((node) => (
              <div
                key={node.id}
                data-testid="dependency-route-node"
                className="dependency-node"
                data-side="route"
                data-lit={hoveredEdge !== null && hoveredEdge.from === node.id}
                style={{ height: ROW_HEIGHT }}
              >
                {node.label}
              </div>
            ))}
          </div>
          <svg data-testid="dependency-graph" viewBox={`0 0 240 ${svgHeight}`} width="240" height={svgHeight} className="dependency-svg">
            {edges.map((edge) => {
              const fromIndex = routeIndexById.get(edge.from)
              const toIndex = dependencyIndexById.get(edge.to)
              if (fromIndex === undefined || toIndex === undefined) return null
              const y1 = COLUMN_PADDING_TOP + fromIndex * ROW_HEIGHT + ROW_HEIGHT / 2
              const y2 = COLUMN_PADDING_TOP + toIndex * ROW_HEIGHT + ROW_HEIGHT / 2
              const isHovered = hoveredEdgeKey === edgeKey(edge)
              const toNode = dependencyNodes.find((node) => node.id === edge.to)
              return (
                <path
                  key={edgeKey(edge)}
                  data-testid="dependency-edge"
                  d={`M 0 ${y1} C 100 ${y1}, 140 ${y2}, 240 ${y2}`}
                  fill="none"
                  className="dependency-edge"
                  data-kind={toNode?.kind}
                  strokeDasharray={edgeDash(toNode?.kind)}
                  strokeWidth={isHovered ? 4 : Math.max(1, (edge.count / maxCount) * 6)}
                  strokeOpacity={hoveredEdgeKey === null ? 0.6 : isHovered ? 1 : 0.18}
                  onMouseEnter={() => setHoveredEdgeKey(edgeKey(edge))}
                  onMouseLeave={() => setHoveredEdgeKey(null)}
                />
              )
            })}
          </svg>
          <div style={{ paddingTop: COLUMN_PADDING_TOP }}>
            {dependencyNodes.map((node) => (
              <div
                key={node.id}
                data-testid="dependency-target-node"
                className="dependency-node"
                data-side="target"
                data-lit={hoveredEdge !== null && hoveredEdge.to === node.id}
                style={{ height: ROW_HEIGHT }}
              >
                {node.kind !== 'route' && <span className="kind dependency-kind" data-kind={node.kind}>
                    {node.kind}
                  </span>}
                {node.label}
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  )
}
