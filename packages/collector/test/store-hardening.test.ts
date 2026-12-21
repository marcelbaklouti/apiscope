import { chmodSync, mkdtempSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import type { ChildSpan, RequestSpan } from '@apiscope/core'
import { SqliteSpanStore } from '../src/store'
import { schemaOfVersion021 } from './schema-0.2.1'

function span(overrides: Partial<RequestSpan>): RequestSpan {
  return {
    id: crypto.randomUUID(),
    traceId: 'trace',
    method: 'GET',
    routePattern: '/users/:id',
    actualPath: '/users/1',
    statusCode: 200,
    timing: { start: 1000, ttfb: 5, duration: 10 },
    framework: 'express',
    runtime: 'node',
    ...overrides
  }
}

function dbChild(id: string, parentSpanId: string): ChildSpan {
  return {
    id,
    parentSpanId,
    traceId: 'trace',
    kind: 'db',
    system: 'postgresql',
    statement: 'SELECT 1',
    operation: 'SELECT',
    target: null,
    rowCount: 1,
    timing: { start: 1001, ttfb: null, duration: 1 }
  }
}

function temporaryDatabasePath(): string {
  return join(mkdtempSync(join(tmpdir(), 'apiscope-hardening-')), 'apiscope.db')
}

function countRows(dbPath: string, table: string): number {
  const db = new Database(dbPath, { readonly: true })
  const count = db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get() as number
  db.close()
  return count
}

describe('SqliteSpanStore retention', () => {
  it('removes child rows of a pruned parent and keeps re-sent spans prunable', async () => {
    const dbPath = temporaryDatabasePath()
    const store = new SqliteSpanStore(dbPath, { retentionRows: 3 })
    await store.insertBatch('demo', { spans: [span({ id: 'resent' })], childSpans: [dbChild('resent-0', 'resent')] })
    for (let round = 1; round <= 3; round += 1) {
      await store.insertBatch('demo', {
        spans: [span({ id: 'resent' }), span({ id: `filler-${round}` })],
        childSpans: [dbChild(`resent-${round}`, 'resent')]
      })
    }
    expect(await store.spanById('resent')).toBeNull()
    await store.close()
    expect(countRows(dbPath, 'spans')).toBe(3)
    expect(countRows(dbPath, 'child_spans')).toBe(0)
  })

  it('stores no child rows without a parent of the same app', async () => {
    const dbPath = temporaryDatabasePath()
    const store = new SqliteSpanStore(dbPath)
    await store.insertBatch('demo', { spans: [span({ id: 'mine' })], childSpans: [dbChild('kept', 'mine'), dbChild('stray', 'unknown')] })
    await store.insertBatch('intruder', { spans: [], childSpans: [dbChild('foreign', 'mine')] })
    await store.clearSpans()
    await store.insertBatch('demo', { spans: [], childSpans: [dbChild('late', 'mine')] })
    await store.close()
    expect(countRows(dbPath, 'child_spans')).toBe(0)
  })

  it('stops growing at the byte limit even when the row limit is far away', async () => {
    const maxStoredBytes = 4 * 1024 * 1024
    const dbPath = temporaryDatabasePath()
    const store = new SqliteSpanStore(dbPath, { retentionRows: 1_000_000, maxStoredBytes })
    const body = 'x'.repeat(60_000)
    for (let batch = 0; batch < 20; batch += 1) {
      await store.insertBatch('demo', {
        spans: Array.from({ length: 10 }, (unused, index) =>
          span({ id: `large-${batch}-${index}`, timing: { start: batch * 10 + index, ttfb: null, duration: 1 }, request: { headers: {}, body, truncated: false, redactedHeaders: [] } })
        ),
        childSpans: []
      })
    }
    const kept = await store.recentSpans(1000)
    expect(kept[0]?.id).toBe('large-19-9')
    expect(kept.length).toBeGreaterThan(20)
    expect(kept.length).toBeLessThan(80)
    await store.close()
    expect(statSync(dbPath).size).toBeLessThan(maxStoredBytes * 1.5)
  })

  it('bounds the payload bytes one read loads while listing every span', async () => {
    const store = new SqliteSpanStore(':memory:', { maxPayloadBytesPerRead: 250_000 })
    const payload = { headers: {}, body: 'y'.repeat(60_000), truncated: false, redactedHeaders: [] }
    await store.insertBatch('demo', {
      spans: Array.from({ length: 10 }, (unused, index) =>
        span({ id: `span-${index}`, statusCode: 500, error: { message: 'boom', stack: 'at x' }, timing: { start: index, ttfb: null, duration: 1 }, request: payload })
      ),
      childSpans: []
    })
    const listed = await store.recentSpans(10)
    expect(listed).toHaveLength(10)
    expect(listed.filter((entry) => entry.request !== undefined)).toHaveLength(4)
    expect(listed[9]?.error).toEqual({ message: 'boom' })
    expect((await store.spanById('span-0'))?.span.request).toEqual(payload)
    expect((await store.searchSpans({}, 10)).filter((entry) => entry.request !== undefined)).toHaveLength(4)
    await store.close()
  })
})

describe('SqliteSpanStore upgrade from 0.2.1', () => {
  function createOldDatabase(): string {
    const dbPath = temporaryDatabasePath()
    const db = new Database(dbPath)
    db.exec(schemaOfVersion021)
    const insertSpan = db.prepare(
      `INSERT INTO spans (id, trace_id, method, route_pattern, actual_path, status_code, start_time, duration, framework, runtime, app_name)
       VALUES (?, 'trace', 'GET', '/users/:id', '/users/1', 200, ?, 5, 'express', 'node', ?)`
    )
    insertSpan.run('old-billing', 1000, 'billing')
    insertSpan.run('old-shop', 2000, 'shop')
    insertSpan.run('old-future', 1e15, 'shop')
    const insertChild = db.prepare(
      `INSERT INTO child_spans (id, parent_span_id, trace_id, kind, start_time, duration, db_system, db_statement, db_operation, db_target, db_row_count)
       VALUES (?, ?, 'trace', 'db', 1001, 1, 'postgresql', 'SELECT 1', 'SELECT', NULL, 1)`
    )
    insertChild.run('billing-child', 'old-billing')
    insertChild.run('shop-child', 'old-shop')
    insertChild.run('orphan', 'pruned-long-ago')
    db.prepare(`INSERT INTO load_runs VALUES ('run', 'smoke', 1, '{}', '{}')`).run()
    db.close()
    return dbPath
  }

  it('keeps spans, child spans and load runs, scopes children by app and drops orphans', async () => {
    const dbPath = createOldDatabase()
    for (let opening = 0; opening < 2; opening += 1) {
      const store = new SqliteSpanStore(dbPath)
      expect(store.recoveredFromCorruption).toBe(false)
      expect((await store.spanById('old-billing'))?.childSpans).toEqual([dbChild('billing-child', 'old-billing')])
      expect((await store.spanById('old-shop'))?.childSpans).toEqual([dbChild('shop-child', 'old-shop')])
      expect(await store.listLoadRuns()).toHaveLength(1)
      await store.close()
    }
    const db = new Database(dbPath, { readonly: true })
    expect(db.prepare('SELECT app_name, id FROM child_spans ORDER BY id').all()).toEqual([
      { app_name: 'billing', id: 'billing-child' },
      { app_name: 'shop', id: 'shop-child' }
    ])
    db.close()
  })

  it('accepts new writes after the upgrade and isolates apps', async () => {
    const store = new SqliteSpanStore(createOldDatabase())
    await store.insertBatch('intruder', { spans: [span({ id: 'old-billing', actualPath: '/forged' })], childSpans: [dbChild('billing-child', 'old-billing')] })
    await store.insertBatch('billing', { spans: [], childSpans: [dbChild('new-child', 'old-billing')] })
    const detail = await store.spanById('old-billing')
    expect(detail?.span.actualPath).toBe('/users/1')
    expect(detail?.childSpans.map((child) => child.id).sort()).toEqual(['billing-child', 'new-child'])
    await store.close()
  })

  it('adopts child rows that version 0.2.1 wrote after a downgrade', async () => {
    const dbPath = createOldDatabase()
    await new SqliteSpanStore(dbPath).close()
    const db = new Database(dbPath)
    db.prepare(
      `INSERT OR REPLACE INTO child_spans
       (id, parent_span_id, trace_id, kind, url, method, status_code, start_time, ttfb, duration, error_json, db_system, db_statement, db_operation, db_target, db_row_count)
       VALUES ('downgraded', 'old-shop', 'trace', 'db', NULL, NULL, NULL, 1001, NULL, 1, NULL, 'postgresql', 'SELECT 1', 'SELECT', NULL, 1)`
    ).run()
    db.close()
    const store = new SqliteSpanStore(dbPath)
    expect((await store.spanById('old-shop'))?.childSpans.map((child) => child.id).sort()).toEqual(['downgraded', 'shop-child'])
    await store.close()
  })

  it('moves stored start times from the far future to the time of the upgrade', async () => {
    const store = new SqliteSpanStore(createOldDatabase())
    expect((await store.spanById('old-future'))?.span.timing.start).toBeLessThanOrEqual(Date.now())
    await store.close()
  })
})

describe.skipIf(process.platform === 'win32')('SqliteSpanStore file permissions', () => {
  const modeOf = (path: string): number => statSync(path).mode & 0o777

  it('creates the database, wal and shm files readable by the owner only', async () => {
    const dbPath = temporaryDatabasePath()
    chmodSync(join(dbPath, '..'), 0o755)
    const store = new SqliteSpanStore(dbPath)
    await store.insertBatch('demo', { spans: [span({})], childSpans: [] })
    expect([dbPath, `${dbPath}-wal`, `${dbPath}-shm`].map(modeOf)).toEqual([0o600, 0o600, 0o600])
    await store.close()
  })

  it('restricts an existing world-readable database', async () => {
    const dbPath = temporaryDatabasePath()
    new Database(dbPath).exec('CREATE TABLE existing (id TEXT)').close()
    chmodSync(dbPath, 0o644)
    const store = new SqliteSpanStore(dbPath)
    await store.insertBatch('demo', { spans: [span({})], childSpans: [] })
    expect([dbPath, `${dbPath}-wal`, `${dbPath}-shm`].map(modeOf)).toEqual([0o600, 0o600, 0o600])
    await store.close()
  })

  it('restricts the replacement and the rotated copy after a corruption', async () => {
    const dbPath = temporaryDatabasePath()
    writeFileSync(dbPath, 'this is not a sqlite database and long enough to not be treated as empty', { mode: 0o644 })
    const store = new SqliteSpanStore(dbPath)
    const directory = join(dbPath, '..')
    const modes = readdirSync(directory).map((name) => modeOf(join(directory, name)))
    expect(new Set(modes)).toEqual(new Set([0o600]))
    await store.close()
  })
})
