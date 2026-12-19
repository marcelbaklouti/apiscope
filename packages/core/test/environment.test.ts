import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_COLLECTOR_HTTP_URL,
  DEFAULT_COLLECTOR_WS_URL,
  isAdapterEnabled,
  readEnvironmentVariables,
  resolveCollectorUrl,
  toCollectorScheme
} from '../src/environment'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('isAdapterEnabled', () => {
  it('is enabled outside production by default', () => {
    expect(isAdapterEnabled(undefined, {})).toBe(true)
    expect(isAdapterEnabled(undefined, { NODE_ENV: 'development' })).toBe(true)
    expect(isAdapterEnabled(undefined, { NODE_ENV: 'test' })).toBe(true)
  })

  it('is disabled in production by default', () => {
    expect(isAdapterEnabled(undefined, { NODE_ENV: 'production' })).toBe(false)
  })

  it('can be enabled in production explicitly or through APISCOPE_ENABLED', () => {
    expect(isAdapterEnabled(true, { NODE_ENV: 'production' })).toBe(true)
    expect(isAdapterEnabled(undefined, { NODE_ENV: 'production', APISCOPE_ENABLED: 'true' })).toBe(true)
    expect(isAdapterEnabled(undefined, { NODE_ENV: 'production', APISCOPE_ENABLED: '1' })).toBe(true)
    expect(isAdapterEnabled(undefined, { NODE_ENV: 'production', APISCOPE_ENABLED: 'false' })).toBe(false)
  })

  it('is always disabled by enabled false or APISCOPE_DISABLED', () => {
    expect(isAdapterEnabled(false, {})).toBe(false)
    expect(isAdapterEnabled(false, { APISCOPE_ENABLED: 'true' })).toBe(false)
    expect(isAdapterEnabled(true, { APISCOPE_DISABLED: 'true' })).toBe(false)
    expect(isAdapterEnabled(undefined, { APISCOPE_DISABLED: 'TRUE', APISCOPE_ENABLED: 'true' })).toBe(false)
    expect(isAdapterEnabled(undefined, { APISCOPE_DISABLED: 'false' })).toBe(true)
  })

  it('reads process.env when no environment is passed', () => {
    vi.stubEnv('NODE_ENV', 'production')
    expect(isAdapterEnabled(undefined)).toBe(false)
    vi.stubEnv('APISCOPE_ENABLED', 'true')
    expect(isAdapterEnabled(undefined)).toBe(true)
  })
})

describe('readEnvironmentVariables', () => {
  it('returns an empty record when process is unavailable', () => {
    vi.stubGlobal('process', undefined)
    expect(readEnvironmentVariables()).toEqual({})
  })
})

describe('toCollectorScheme', () => {
  it('converts http forms to websocket forms', () => {
    expect(toCollectorScheme('http://127.0.0.1:4620', 'ws')).toBe('ws://127.0.0.1:4620')
    expect(toCollectorScheme('HTTPS://collector.test/base', 'ws')).toBe('wss://collector.test/base')
    expect(toCollectorScheme('ws://127.0.0.1:4620', 'ws')).toBe('ws://127.0.0.1:4620')
  })

  it('converts websocket forms to http forms', () => {
    expect(toCollectorScheme('ws://127.0.0.1:4620', 'http')).toBe('http://127.0.0.1:4620')
    expect(toCollectorScheme('wss://collector.test', 'http')).toBe('https://collector.test')
    expect(toCollectorScheme('https://collector.test', 'http')).toBe('https://collector.test')
  })

  it('adds a scheme to bare host and port values', () => {
    expect(toCollectorScheme('127.0.0.1:4620', 'ws')).toBe('ws://127.0.0.1:4620')
    expect(toCollectorScheme('localhost:4620', 'http')).toBe('http://localhost:4620')
  })
})

describe('resolveCollectorUrl', () => {
  it('prefers the explicit option', () => {
    expect(resolveCollectorUrl('http://10.0.0.1:1', 'ws', { APISCOPE_COLLECTOR_URL: 'ws://other:2' })).toBe(
      'ws://10.0.0.1:1'
    )
  })

  it('falls back to APISCOPE_COLLECTOR_URL and converts its scheme', () => {
    expect(resolveCollectorUrl(undefined, 'ws', { APISCOPE_COLLECTOR_URL: ' http://127.0.0.1:5000 ' })).toBe(
      'ws://127.0.0.1:5000'
    )
    expect(resolveCollectorUrl(undefined, 'http', { APISCOPE_COLLECTOR_URL: 'ws://127.0.0.1:5000' })).toBe(
      'http://127.0.0.1:5000'
    )
  })

  it('uses the loopback default when nothing is configured', () => {
    expect(resolveCollectorUrl(undefined, 'ws', {})).toBe(DEFAULT_COLLECTOR_WS_URL)
    expect(resolveCollectorUrl(undefined, 'http', { APISCOPE_COLLECTOR_URL: '' })).toBe(DEFAULT_COLLECTOR_HTTP_URL)
    expect(DEFAULT_COLLECTOR_WS_URL).toBe('ws://127.0.0.1:4620')
    expect(DEFAULT_COLLECTOR_HTTP_URL).toBe('http://127.0.0.1:4620')
  })
})
