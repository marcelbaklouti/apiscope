import { resolveStore, type ClickHouseStoreModule, type SpanStore, type StorageConfig } from '@apiscope/collector'
import { resolveSecret } from './secrets'

async function loadClickHouseStore(): Promise<ClickHouseStoreModule> {
  try {
    return (await import('@apiscope/store-clickhouse')) as ClickHouseStoreModule
  } catch {
    throw new Error('ClickHouse storage needs @apiscope/store-clickhouse. Install it next to apiscope: npm i @apiscope/store-clickhouse')
  }
}

export async function resolveStorage(storage: StorageConfig | undefined): Promise<SpanStore | undefined> {
  if (storage === undefined) return undefined
  if (storage.driver === 'sqlite') return resolveStore(storage)
  return resolveStore(
    {
      driver: 'clickhouse',
      url: resolveSecret(storage.url),
      ...(storage.username === undefined ? {} : { username: resolveSecret(storage.username) }),
      ...(storage.password === undefined ? {} : { password: resolveSecret(storage.password) }),
      ...(storage.database === undefined ? {} : { database: storage.database }),
      ...(storage.retentionDays === undefined ? {} : { retentionDays: storage.retentionDays })
    },
    { loadClickHouseStore }
  )
}
