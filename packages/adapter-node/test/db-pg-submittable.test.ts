import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChildSpan, SpanBatchPayload } from '@apiscope/core'
import { instrumentPg } from '../src/db/pg'
import { registerActiveRuntime } from '../src/db/registry'
import { AdapterRuntime } from '../src/runtime'
import type { CollectorTransport } from '../src/transport'

function fakeTransport(): CollectorTransport {
  return {
    start: vi.fn(),
    setRoutes: vi.fn(),
    sendBatch: (batch: SpanBatchPayload) => batch,
    stop: vi.fn(async () => {})
  } as unknown as CollectorTransport
}

function fakePgModule() {
  const receivedArguments: unknown[][] = []
  class Client {
    query(...args: unknown[]): unknown {
      receivedArguments.push(args)
      const first = args[0]
      if (first !== null && typeof first === 'object' && 'submit' in first) return first
      return Promise.resolve({ rowCount: 1 })
    }
  }
  class Pool {
    query(...args: unknown[]): unknown {
      receivedArguments.push(args)
      const first = args[0]
      if (first !== null && typeof first === 'object' && 'submit' in first) return first
      return Promise.resolve({ rowCount: 2 })
    }
  }
  return { module: { Client, Pool }, receivedArguments, Client, Pool }
}

let runtime: AdapterRuntime | undefined

afterEach(async () => {
  if (runtime !== undefined) await runtime.shutdown()
  runtime = undefined
})

function activeRuntimeRecording(): { childSpans: ChildSpan[]; activeRuntime: AdapterRuntime } {
  const activeRuntime = new AdapterRuntime({ appName: 'demo', framework: 'express', transport: fakeTransport() })
  runtime = activeRuntime
  registerActiveRuntime(activeRuntime)
  const childSpans: ChildSpan[] = []
  vi.spyOn(activeRuntime, 'recordChildSpan').mockImplementation((childSpan) => {
    childSpans.push(childSpan)
  })
  return { childSpans, activeRuntime }
}

describe('pg instrumentation with submittables', () => {
  it('passes a cursor-like submittable through untouched and returns it unchanged', () => {
    const { module, receivedArguments, Client } = fakePgModule()
    instrumentPg(module)
    const { childSpans, activeRuntime } = activeRuntimeRecording()
    const cursor = { text: 'SELECT * FROM big_table', values: [1], submit: () => {} }
    const client = new Client()
    const returned = activeRuntime.runWithSpan(activeRuntime.newIds(), () => client.query(cursor))
    expect(returned).toBe(cursor)
    expect(receivedArguments).toEqual([[cursor]])
    expect(childSpans).toHaveLength(0)
  })

  it('passes a stream-like submittable through on a pool with extra arguments', () => {
    const { module, receivedArguments, Pool } = fakePgModule()
    instrumentPg(module)
    const { activeRuntime } = activeRuntimeRecording()
    const queryStream = { text: 'SELECT 1', submit: () => {}, on: () => {} }
    const pool = new Pool()
    const returned = activeRuntime.runWithSpan(activeRuntime.newIds(), () => pool.query(queryStream, ['extra']))
    expect(returned).toBe(queryStream)
    expect(receivedArguments).toEqual([[queryStream, ['extra']]])
  })

  it('still records a db child span for plain text queries', async () => {
    const { module, Client } = fakePgModule()
    instrumentPg(module)
    const { childSpans, activeRuntime } = activeRuntimeRecording()
    const client = new Client()
    const result = await activeRuntime.runWithSpan(activeRuntime.newIds(), () => client.query('SELECT 1'))
    expect(result).toEqual({ rowCount: 1 })
    expect(childSpans).toHaveLength(1)
    expect(childSpans[0]?.kind).toBe('db')
  })
})
