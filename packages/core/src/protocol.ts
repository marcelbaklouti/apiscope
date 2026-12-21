import {
  APP_NAME_MAX_LENGTH,
  BATCH_MAX_CHILD_SPANS,
  BATCH_MAX_SPANS,
  FLAMEGRAPH_MAX_DEPTH,
  FLAMEGRAPH_MAX_NODES,
  IDENTIFIER_MAX_LENGTH,
  PROTOCOL_VERSION,
  REGISTRY_MAX_ROUTES,
  VALIDATION_ISSUE_LIMIT
} from './constants'
import type { ChildSpan, FlameNode, RequestSpan, RouteRegistryEntry, Runtime } from './types'
import {
  validateChildSpan,
  validateRequestSpan,
  validateRouteRegistryEntry,
  type ValidationIssue
} from './validate'

export interface AppMetadata {
  name: string
  framework: string
  runtime: Runtime
  pid?: number
}

export interface HandshakeMessage {
  type: 'handshake'
  protocolVersion: number
  app: AppMetadata
  routes: RouteRegistryEntry[]
}

export interface SpanBatchMessage {
  type: 'span-batch'
  protocolVersion: number
  spans: RequestSpan[]
  childSpans: ChildSpan[]
  droppedCount: number
}

export interface RegistryUpdateMessage {
  type: 'registry-update'
  protocolVersion: number
  routes: RouteRegistryEntry[]
}

export interface ProfileRequestMessage {
  type: 'profile-request'
  protocolVersion: number
  requestId: string
  durationMs: number
}

export interface ProfileResultMessage {
  type: 'profile-result'
  protocolVersion: number
  requestId: string
  ok: boolean
  flamegraph?: FlameNode
  pprofBase64?: string
  error?: string
}

export type WireMessage =
  | HandshakeMessage
  | SpanBatchMessage
  | RegistryUpdateMessage
  | ProfileRequestMessage
  | ProfileResultMessage

export type DecodeError =
  | { kind: 'invalid-json' }
  | { kind: 'version-mismatch'; received: unknown; supported: number }
  | { kind: 'invalid-shape'; issues: ValidationIssue[] }

export type DecodeResult = { ok: true; message: WireMessage } | { ok: false; error: DecodeError }

const messageTypes = ['handshake', 'span-batch', 'registry-update', 'profile-request', 'profile-result'] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function prefixIssues(issues: ValidationIssue[], prefix: string): ValidationIssue[] {
  return issues.map((issue) => ({
    path: issue.path === '' ? prefix : `${prefix}.${issue.path}`,
    expected: issue.expected
  }))
}

function validateEntries(
  value: unknown,
  field: string,
  maximumEntries: number,
  validateEntry: (entry: unknown) => ValidationIssue[]
): ValidationIssue[] {
  if (!Array.isArray(value)) return [{ path: field, expected: 'array' }]
  if (value.length > maximumEntries) return [{ path: field, expected: `at most ${maximumEntries} entries` }]
  const issues: ValidationIssue[] = []
  for (let index = 0; index < value.length; index += 1) {
    const entryIssues = validateEntry(value[index])
    if (entryIssues.length === 0) continue
    issues.push(...prefixIssues(entryIssues, `${field}[${index}]`))
    if (issues.length >= VALIDATION_ISSUE_LIMIT) return issues.slice(0, VALIDATION_ISSUE_LIMIT)
  }
  return issues
}

function validateHandshake(value: Record<string, unknown>): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  const app = value['app']
  if (!isRecord(app)) {
    issues.push({ path: 'app', expected: 'object' })
  } else {
    if (typeof app['name'] !== 'string') issues.push({ path: 'app.name', expected: 'string' })
    else if (app['name'].length > APP_NAME_MAX_LENGTH) {
      issues.push({ path: 'app.name', expected: `string of at most ${APP_NAME_MAX_LENGTH} characters` })
    }
    if (typeof app['framework'] !== 'string') issues.push({ path: 'app.framework', expected: 'string' })
    if (!['node', 'bun', 'deno', 'edge'].includes(app['runtime'] as string)) {
      issues.push({ path: 'app.runtime', expected: 'node | bun | deno | edge' })
    }
    if (app['pid'] !== undefined && typeof app['pid'] !== 'number') {
      issues.push({ path: 'app.pid', expected: 'number' })
    }
  }
  issues.push(...validateEntries(value['routes'], 'routes', REGISTRY_MAX_ROUTES, validateRouteRegistryEntry))
  return issues
}

function validateSpanBatch(value: Record<string, unknown>): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  issues.push(...validateEntries(value['spans'], 'spans', BATCH_MAX_SPANS, validateRequestSpan))
  issues.push(...validateEntries(value['childSpans'], 'childSpans', BATCH_MAX_CHILD_SPANS, validateChildSpan))
  if (typeof value['droppedCount'] !== 'number' || !Number.isFinite(value['droppedCount']) || value['droppedCount'] < 0) {
    issues.push({ path: 'droppedCount', expected: 'non-negative number' })
  }
  return issues
}

interface PendingFlameNode {
  value: unknown
  depth: number
  parent: PendingFlameNode | null
  childIndex: number
}

function flameNodePath(node: PendingFlameNode): string {
  const segments: string[] = []
  let current: PendingFlameNode | null = node
  while (current !== null && current.parent !== null) {
    segments.push(`children[${current.childIndex}]`)
    current = current.parent
  }
  return segments.reverse().join('.')
}

function joinPath(base: string, field: string): string {
  if (field === '') return base
  return base === '' ? field : `${base}.${field}`
}

function validateFlameNode(root: unknown): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  const pending: PendingFlameNode[] = [{ value: root, depth: 1, parent: null, childIndex: 0 }]
  let visitedNodeCount = 0
  while (pending.length > 0 && issues.length < VALIDATION_ISSUE_LIMIT) {
    const current = pending.pop()!
    visitedNodeCount += 1
    if (current.depth > FLAMEGRAPH_MAX_DEPTH) {
      return [{ path: flameNodePath(current), expected: `flamegraph depth <= ${FLAMEGRAPH_MAX_DEPTH}` }]
    }
    const node = current.value
    const reportIssue = (field: string, expected: string) => {
      issues.push({ path: joinPath(flameNodePath(current), field), expected })
    }
    if (!isRecord(node)) {
      reportIssue('', 'object')
      continue
    }
    if (typeof node['name'] !== 'string') reportIssue('name', 'string')
    if (typeof node['file'] !== 'string') reportIssue('file', 'string')
    if (typeof node['line'] !== 'number') reportIssue('line', 'number')
    if (typeof node['value'] !== 'number') reportIssue('value', 'number')
    const children = node['children']
    if (!Array.isArray(children)) {
      reportIssue('children', 'array')
      continue
    }
    if (visitedNodeCount + pending.length + children.length > FLAMEGRAPH_MAX_NODES) {
      return [{ path: '', expected: `flamegraph node count <= ${FLAMEGRAPH_MAX_NODES}` }]
    }
    for (let childIndex = children.length - 1; childIndex >= 0; childIndex--) {
      pending.push({ value: children[childIndex], depth: current.depth + 1, parent: current, childIndex })
    }
  }
  return issues
}

function validateProfileRequest(value: Record<string, unknown>): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  if (typeof value['requestId'] !== 'string' || value['requestId'] === '') {
    issues.push({ path: 'requestId', expected: 'non-empty string' })
  } else if (value['requestId'].length > IDENTIFIER_MAX_LENGTH) {
    issues.push({ path: 'requestId', expected: `string of at most ${IDENTIFIER_MAX_LENGTH} characters` })
  }
  if (typeof value['durationMs'] !== 'number' || value['durationMs'] <= 0) {
    issues.push({ path: 'durationMs', expected: 'positive number' })
  }
  return issues
}

function validateProfileResult(value: Record<string, unknown>): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  if (typeof value['requestId'] !== 'string' || value['requestId'] === '') {
    issues.push({ path: 'requestId', expected: 'non-empty string' })
  } else if (value['requestId'].length > IDENTIFIER_MAX_LENGTH) {
    issues.push({ path: 'requestId', expected: `string of at most ${IDENTIFIER_MAX_LENGTH} characters` })
  }
  if (typeof value['ok'] !== 'boolean') issues.push({ path: 'ok', expected: 'boolean' })
  if (value['flamegraph'] !== undefined) issues.push(...prefixIssues(validateFlameNode(value['flamegraph']), 'flamegraph'))
  if (value['pprofBase64'] !== undefined && typeof value['pprofBase64'] !== 'string') {
    issues.push({ path: 'pprofBase64', expected: 'string' })
  }
  if (value['error'] !== undefined && typeof value['error'] !== 'string') {
    issues.push({ path: 'error', expected: 'string' })
  }
  return issues
}

export function encodeWireMessage(message: WireMessage): string {
  return JSON.stringify(message)
}

export function decodeWireMessage(raw: string): DecodeResult {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false, error: { kind: 'invalid-json' } }
  }
  return decodeWireValue(parsed)
}

export function decodeWireValue(parsed: unknown): DecodeResult {
  if (!isRecord(parsed)) {
    return { ok: false, error: { kind: 'invalid-shape', issues: [{ path: '', expected: 'object' }] } }
  }
  if (parsed['protocolVersion'] !== PROTOCOL_VERSION) {
    return {
      ok: false,
      error: { kind: 'version-mismatch', received: parsed['protocolVersion'], supported: PROTOCOL_VERSION }
    }
  }
  const type = parsed['type']
  if (typeof type !== 'string' || !messageTypes.includes(type as (typeof messageTypes)[number])) {
    return {
      ok: false,
      error: { kind: 'invalid-shape', issues: [{ path: 'type', expected: messageTypes.join(' | ') }] }
    }
  }
  const issues =
    type === 'handshake'
      ? validateHandshake(parsed)
      : type === 'span-batch'
        ? validateSpanBatch(parsed)
        : type === 'registry-update'
          ? validateEntries(parsed['routes'], 'routes', REGISTRY_MAX_ROUTES, validateRouteRegistryEntry)
          : type === 'profile-request'
            ? validateProfileRequest(parsed)
            : validateProfileResult(parsed)
  if (issues.length > 0) return { ok: false, error: { kind: 'invalid-shape', issues } }
  return { ok: true, message: parsed as unknown as WireMessage }
}
