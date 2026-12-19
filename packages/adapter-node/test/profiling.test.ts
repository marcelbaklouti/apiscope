import { describe, expect, it } from 'vitest'
import { FLAMEGRAPH_MAX_DEPTH, FLAMEGRAPH_MAX_NODES, PROTOCOL_VERSION, decodeWireMessage, encodeWireMessage, type FlameNode } from '@apiscope/core'
import type { CpuProfile, CpuProfileNode } from '../src/profiling/capture'
import { captureCpuProfile } from '../src/profiling/capture'
import { buildFlamegraph } from '../src/profiling/flamegraph'
import { cpuProfileToPprof } from '../src/profiling/pprof'

function busy(millis: number): void {
  const end = Date.now() + millis
  let value = 0
  while (Date.now() < end) value += Math.sqrt(value + 1)
  if (value === -1) throw new Error('unreachable')
}

describe('cpu profiling', () => {
  it('captures a profile and builds a flamegraph with positive value', async () => {
    const promise = captureCpuProfile(300)
    busy(250)
    const profile = await promise
    expect(profile.nodes.length).toBeGreaterThan(0)
    const flame = buildFlamegraph(profile)
    expect(flame.value).toBeGreaterThan(0)
    expect(flame.children.length).toBeGreaterThan(0)
  })

  it('encodes the profile to non-empty pprof bytes', async () => {
    const promise = captureCpuProfile(200)
    busy(150)
    const profile = await promise
    const bytes = cpuProfileToPprof(profile)
    expect(bytes.byteLength).toBeGreaterThan(0)
  })

  it('limits flamegraph depth for deeply recursive profiles and keeps the total value', () => {
    const chainLength = 20000
    const nodes: CpuProfileNode[] = Array.from({ length: chainLength }, (_, index) => ({
      id: index + 1,
      callFrame: { functionName: `frame${index}`, url: 'file:///app.js', lineNumber: index },
      hitCount: 1,
      children: index + 1 < chainLength ? [index + 2] : []
    }))
    const flame = buildFlamegraph(syntheticProfile(nodes))
    expect(depthOf(flame)).toBe(FLAMEGRAPH_MAX_DEPTH)
    expect(flame.value).toBe(chainLength)
    expect(decodesAsProfileResult(flame)).toBe(true)
  })

  it('limits flamegraph node count for very wide profiles and keeps the total value', () => {
    const childCount = FLAMEGRAPH_MAX_NODES + 50000
    const children: CpuProfileNode[] = Array.from({ length: childCount }, (_, index) => ({
      id: index + 2,
      callFrame: { functionName: `leaf${index}`, url: '', lineNumber: 0 },
      hitCount: 1
    }))
    const root: CpuProfileNode = {
      id: 1,
      callFrame: { functionName: '(root)', url: '', lineNumber: 0 },
      hitCount: 0,
      children: children.map((child) => child.id)
    }
    const flame = buildFlamegraph(syntheticProfile([root, ...children]))
    expect(countNodes(flame)).toBeLessThanOrEqual(FLAMEGRAPH_MAX_NODES)
    expect(flame.value).toBe(childCount)
    expect(decodesAsProfileResult(flame)).toBe(true)
  })
})

function syntheticProfile(nodes: CpuProfileNode[]): CpuProfile {
  const sampleCount = nodes.reduce((sum, node) => sum + (node.hitCount ?? 0), 0)
  return { nodes, startTime: 0, endTime: sampleCount, samples: new Array<number>(sampleCount).fill(1), timeDeltas: [] }
}

function depthOf(root: FlameNode): number {
  let deepest = 0
  const pending: Array<{ node: FlameNode; depth: number }> = [{ node: root, depth: 1 }]
  while (pending.length > 0) {
    const { node, depth } = pending.pop()!
    deepest = Math.max(deepest, depth)
    for (const child of node.children) pending.push({ node: child, depth: depth + 1 })
  }
  return deepest
}

function countNodes(root: FlameNode): number {
  let count = 0
  const pending: FlameNode[] = [root]
  while (pending.length > 0) {
    const node = pending.pop()!
    count += 1
    for (const child of node.children) pending.push(child)
  }
  return count
}

function serializeIteratively(root: FlameNode): string {
  const parts: string[] = []
  const pending: Array<FlameNode | string> = [root]
  while (pending.length > 0) {
    const item = pending.pop()!
    if (typeof item === 'string') {
      parts.push(item)
      continue
    }
    parts.push(`{"name":${JSON.stringify(item.name)},"file":${JSON.stringify(item.file)},"line":${item.line},"value":${item.value},"children":[`)
    pending.push(']}')
    for (let index = item.children.length - 1; index >= 0; index--) {
      pending.push(item.children[index]!)
      if (index > 0) pending.push(',')
    }
  }
  return parts.join('')
}

function decodesAsProfileResult(flame: FlameNode): boolean {
  const envelope = encodeWireMessage({ type: 'profile-result', protocolVersion: PROTOCOL_VERSION, requestId: 'r', ok: true })
  const raw = `${envelope.slice(0, -1)},"flamegraph":${serializeIteratively(flame)}}`
  return decodeWireMessage(raw).ok
}
