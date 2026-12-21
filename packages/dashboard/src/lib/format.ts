export type StatusClass = '2xx' | '3xx' | '4xx' | '5xx'

export function statusClass(statusCode: number): StatusClass {
  if (statusCode >= 500 || statusCode === 0) return '5xx'
  if (statusCode >= 400) return '4xx'
  if (statusCode >= 300) return '3xx'
  return '2xx'
}

export type Signal = 'ok' | 'slow' | 'client' | 'server'

export const DEFAULT_SLOW_REQUEST_MS = 500

export function statusSignal(statusCode: number): Exclude<Signal, 'slow'> {
  const kind = statusClass(statusCode)
  if (kind === '5xx') return 'server'
  return kind === '4xx' ? 'client' : 'ok'
}

export function requestSignal(statusCode: number, durationMs: number, slowRequestMs: number): Signal {
  const signal = statusSignal(statusCode)
  return signal === 'ok' && durationMs >= slowRequestMs ? 'slow' : signal
}

export function formatMilliseconds(milliseconds: number): string {
  if (milliseconds < 1) return `${Math.round(milliseconds * 1000)} µs`
  if (milliseconds < 10) return `${milliseconds.toFixed(1)} ms`
  if (milliseconds < 1000) return `${Math.round(milliseconds)} ms`
  return `${(milliseconds / 1000).toFixed(2)} s`
}

export function quantile(sorted: number[], fraction: number): number | null {
  if (sorted.length === 0) return null
  const rank = Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))
  return sorted[rank] ?? null
}

export function humanizeBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const kilobytes = bytes / 1024
  if (kilobytes < 1024) return `${Math.round(kilobytes)} KB`
  return `${(kilobytes / 1024).toFixed(1)} MB`
}

export function relativeTime(timestamp: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - timestamp) / 1000))
  if (seconds < 60) return `${seconds} s ago`
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes} min ago`
  return new Date(timestamp).toLocaleTimeString()
}
