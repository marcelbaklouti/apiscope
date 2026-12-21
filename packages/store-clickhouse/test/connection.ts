import { ClickHouseContainer, type StartedClickHouseContainer } from '@testcontainers/clickhouse'

export interface ClickHouseConnection {
  url: string
  username: string
  password: string
}

const externalUrl = process.env.APISCOPE_CLICKHOUSE_URL

export const clickHouseIsUnavailable = process.env.APISCOPE_SKIP_CONTAINERS === 'true' && externalUrl === undefined

export async function connectToClickHouse(): Promise<{ connection: ClickHouseConnection; container: StartedClickHouseContainer | undefined }> {
  if (externalUrl !== undefined) {
    return {
      connection: {
        url: externalUrl,
        username: process.env.APISCOPE_CLICKHOUSE_USER ?? 'default',
        password: process.env.APISCOPE_CLICKHOUSE_PASSWORD ?? ''
      },
      container: undefined
    }
  }
  const container = await new ClickHouseContainer('clickhouse/clickhouse-server:24.8').start()
  return { connection: { url: container.getHttpUrl(), username: container.getUsername(), password: container.getPassword() }, container }
}

export function uniqueDatabaseName(): string {
  return `apiscope_${Math.random().toString(36).slice(2)}`
}
