import type { RequestSpan } from '@apiscope/core'
import { LoadRunRejectedError, validateTargetBaseUrl, type LoadRunPolicy } from './load-run-request'

export interface ReplayResult {
  statusCode: number
  headers: Record<string, string>
  body: string
  bodyTruncated: boolean
  durationMs: number
}

const REPLAY_TIMEOUT_MS = 30_000
const MAX_REPLAY_RESPONSE_BYTES = 256 * 1024
const REDACTED_MARKER = '[redacted]'
const droppedRequestHeaders = new Set([
  'host',
  'content-length',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
  'proxy-connection',
  'te',
  'trailer',
  'expect',
  'traceparent',
  'tracestate',
  'apiscope-load-run'
])
const bodylessMethods = new Set(['GET', 'HEAD'])

export class ReplayRejectedError extends Error {}

export function replayRequestHeaders(span: RequestSpan): Record<string, string> {
  const captured = span.request?.headers ?? {}
  const headers: Record<string, string> = {}
  for (const [name, value] of Object.entries(captured)) {
    const lowerName = name.toLowerCase()
    if (droppedRequestHeaders.has(lowerName)) continue
    if (value === REDACTED_MARKER || value.includes(REDACTED_MARKER)) continue
    headers[lowerName] = value
  }
  headers['apiscope-replay-of'] = span.id
  return headers
}

async function readCappedBody(response: Response): Promise<{ body: string; truncated: boolean }> {
  if (response.body === null) return { body: '', truncated: false }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let receivedBytes = 0
  let truncated = false
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    const remaining = MAX_REPLAY_RESPONSE_BYTES - receivedBytes
    if (value.byteLength > remaining) {
      chunks.push(value.subarray(0, remaining))
      truncated = true
      await reader.cancel()
      break
    }
    chunks.push(value)
    receivedBytes += value.byteLength
  }
  return { body: new TextDecoder('utf-8', { fatal: false }).decode(Buffer.concat(chunks)), truncated }
}

export async function replaySpan(span: RequestSpan, baseUrlInput: unknown, policy: LoadRunPolicy): Promise<ReplayResult> {
  let baseUrl: string
  try {
    baseUrl = validateTargetBaseUrl(baseUrlInput, policy, 'baseUrl')
  } catch (error) {
    throw new ReplayRejectedError(error instanceof LoadRunRejectedError ? error.message : 'baseUrl is invalid')
  }
  const targetUrl = new URL(span.actualPath, baseUrl)
  if (targetUrl.origin !== new URL(baseUrl).origin) {
    throw new ReplayRejectedError('captured path would leave the configured base url; replay refused')
  }
  const capturedBody = span.request?.body
  const sendsBody = capturedBody !== undefined && !bodylessMethods.has(span.method.toUpperCase())
  const startedAt = performance.now()
  const response = await fetch(targetUrl, {
    method: span.method,
    headers: replayRequestHeaders(span),
    redirect: 'manual',
    signal: AbortSignal.timeout(REPLAY_TIMEOUT_MS),
    ...(sendsBody ? { body: capturedBody } : {})
  })
  const { body, truncated } = await readCappedBody(response)
  const durationMs = performance.now() - startedAt
  const headers: Record<string, string> = {}
  response.headers.forEach((value, name) => {
    headers[name] = value
  })
  return { statusCode: response.status, headers, body, bodyTruncated: truncated, durationMs }
}
