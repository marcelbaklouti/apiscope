import type { IncomingMessage } from 'node:http'
import { constantTimeEqual } from './constant-time'

export interface IngestIdentity {
  appName: string
}

export interface IngestAuthenticator {
  authenticate(request: IncomingMessage): IngestIdentity | null
}

export interface TokenEntry {
  appName: string
  token: string
}

function headerValue(request: IncomingMessage, name: string): string | null {
  const value = request.headers[name]
  if (value === undefined) return null
  return Array.isArray(value) ? (value[0] ?? null) : value
}

function presentedToken(request: IncomingMessage): string | null {
  const authorization = headerValue(request, 'authorization')
  const token = authorization !== null && authorization.startsWith('Bearer ') ? authorization.slice(7) : headerValue(request, 'x-apiscope-token')
  if (token === null || token === '') return null
  return token
}

export function createNoneIngestAuthenticator(): IngestAuthenticator {
  return {
    authenticate(request) {
      return { appName: headerValue(request, 'x-apiscope-app') ?? '' }
    }
  }
}

export function createTokenIngestAuthenticator(tokens: TokenEntry[]): IngestAuthenticator {
  for (const entry of tokens) {
    if (entry.token === '') throw new Error(`apiscope: the ingest token for app ${JSON.stringify(entry.appName)} is empty`)
  }
  return {
    authenticate(request) {
      const token = presentedToken(request)
      if (token === null) return null
      let matchedEntry: TokenEntry | null = null
      for (const entry of tokens) {
        if (constantTimeEqual(entry.token, token) && matchedEntry === null) matchedEntry = entry
      }
      return matchedEntry === null ? null : { appName: matchedEntry.appName }
    }
  }
}
