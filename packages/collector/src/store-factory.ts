import type { SpanStore } from './store-interface'
import { SqliteSpanStore } from './store'

export type StorageConfig =
  | { driver: 'sqlite'; dbPath: string; retentionRows?: number }
  | { driver: 'clickhouse'; url: string; username?: string; password?: string; database?: string; retentionDays?: number }

export interface ClickHouseStoreModule {
  ClickHouseSpanStore: new (options: {
    url: string
    username?: string
    password?: string
    database?: string
    retentionDays?: number | null
  }) => SpanStore
}

export interface ResolveStoreOptions {
  loadClickHouseStore?: () => Promise<ClickHouseStoreModule>
}

async function importClickHouseStoreByName(): Promise<ClickHouseStoreModule> {
  const clickhouseModuleName = '@apiscope/store-clickhouse'
  return (await import(clickhouseModuleName)) as ClickHouseStoreModule
}

export async function resolveStore(config: StorageConfig, options: ResolveStoreOptions = {}): Promise<SpanStore> {
  if (config.driver === 'sqlite') {
    const store = new SqliteSpanStore(config.dbPath, config.retentionRows === undefined ? {} : { retentionRows: config.retentionRows })
    await store.init()
    return store
  }
  const loadClickHouseStore = options.loadClickHouseStore ?? importClickHouseStoreByName
  const { ClickHouseSpanStore } = await loadClickHouseStore()
  const store = new ClickHouseSpanStore({
    url: config.url,
    ...(config.username === undefined ? {} : { username: config.username }),
    ...(config.password === undefined ? {} : { password: config.password }),
    ...(config.database === undefined ? {} : { database: config.database }),
    ...(config.retentionDays === undefined ? {} : { retentionDays: config.retentionDays })
  })
  await store.init()
  return store
}
