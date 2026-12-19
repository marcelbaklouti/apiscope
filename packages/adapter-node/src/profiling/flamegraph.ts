import { FLAMEGRAPH_MAX_DEPTH, FLAMEGRAPH_MAX_NODES, type FlameNode } from '@apiscope/core'
import type { CpuProfile, CpuProfileNode } from './capture'

function deriveSamplingIntervalMicros(profile: CpuProfile): number {
  if (profile.samples.length === 0) return 0
  return (profile.endTime - profile.startTime) / profile.samples.length
}

function frameName(node: CpuProfileNode): string {
  return node.callFrame.functionName === '' ? '(anonymous)' : node.callFrame.functionName
}

function findRootNode(profile: CpuProfile): CpuProfileNode | undefined {
  const childIds = new Set<number>()
  for (const node of profile.nodes) {
    for (const childId of node.children ?? []) childIds.add(childId)
  }
  return profile.nodes.find((node) => !childIds.has(node.id)) ?? profile.nodes[0]
}

function subtreeTotalsMicros(
  rootNode: CpuProfileNode,
  nodesById: Map<number, CpuProfileNode>,
  samplingIntervalMicros: number
): Map<number, number> {
  const totals = new Map<number, number>()
  const entered = new Set<number>()
  const pending: Array<{ node: CpuProfileNode; childrenPushed: boolean }> = [{ node: rootNode, childrenPushed: false }]
  entered.add(rootNode.id)
  while (pending.length > 0) {
    const current = pending[pending.length - 1]!
    if (!current.childrenPushed) {
      current.childrenPushed = true
      for (const childId of current.node.children ?? []) {
        const child = nodesById.get(childId)
        if (child === undefined || entered.has(childId)) continue
        entered.add(childId)
        pending.push({ node: child, childrenPushed: false })
      }
      continue
    }
    pending.pop()
    let total = (current.node.hitCount ?? 0) * samplingIntervalMicros
    for (const childId of current.node.children ?? []) total += totals.get(childId) ?? 0
    totals.set(current.node.id, total)
  }
  return totals
}

function flameNodeOf(node: CpuProfileNode, totals: Map<number, number>): FlameNode {
  return {
    name: frameName(node),
    file: node.callFrame.url,
    line: node.callFrame.lineNumber,
    value: totals.get(node.id) ?? 0,
    children: []
  }
}

export function buildFlamegraph(profile: CpuProfile): FlameNode {
  const rootNode = findRootNode(profile)
  if (rootNode === undefined) {
    return { name: '(program)', file: '', line: 0, value: 0, children: [] }
  }
  const nodesById = new Map(profile.nodes.map((node) => [node.id, node]))
  const totals = subtreeTotalsMicros(rootNode, nodesById, deriveSamplingIntervalMicros(profile))
  const root = { ...flameNodeOf(rootNode, totals), name: '(program)' }
  const queue: Array<{ source: CpuProfileNode; output: FlameNode; depth: number }> = [{ source: rootNode, output: root, depth: 1 }]
  let emittedNodeCount = 1
  for (let queueIndex = 0; queueIndex < queue.length && emittedNodeCount < FLAMEGRAPH_MAX_NODES; queueIndex++) {
    const { source, output, depth } = queue[queueIndex]!
    if (depth >= FLAMEGRAPH_MAX_DEPTH) continue
    for (const childId of source.children ?? []) {
      if (emittedNodeCount >= FLAMEGRAPH_MAX_NODES) break
      const child = nodesById.get(childId)
      if (child === undefined || !totals.has(childId)) continue
      const childOutput = flameNodeOf(child, totals)
      output.children.push(childOutput)
      emittedNodeCount += 1
      queue.push({ source: child, output: childOutput, depth: depth + 1 })
    }
  }
  return root
}
