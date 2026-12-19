import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config'

function writeConfig(content: string): string {
  const directory = mkdtempSync(join(tmpdir(), 'apiscope-config-'))
  const configPath = join(directory, 'apiscope.config.ts')
  writeFileSync(configPath, content)
  return configPath
}

describe('transport security configuration', () => {
  it('reports the exact path for an unsafe clickhouse database name', async () => {
    const configPath = writeConfig(`
      export default {
        collector: { storage: { driver: 'clickhouse', url: 'http://127.0.0.1:8123', database: 'apiscope; DROP TABLE x' } }
      }
    `)
    await expect(loadConfig(configPath)).rejects.toThrow(/collector\.storage\.database/)
  })

  it('accepts a clickhouse database name that is a plain identifier', async () => {
    const configPath = writeConfig(`
      export default {
        collector: { storage: { driver: 'clickhouse', url: 'http://127.0.0.1:8123', database: 'apiscope_prod' } }
      }
    `)
    const config = await loadConfig(configPath)
    expect(config.collector?.storage).toMatchObject({ database: 'apiscope_prod' })
  })

  it('loads otlp export tls material', async () => {
    const configPath = writeConfig(`
      export default {
        otlp: {
          export: {
            endpoint: 'https://otel.internal:4317',
            protocol: 'grpc',
            tls: { ca: 'file:/etc/apiscope/ca.pem', cert: 'file:/etc/apiscope/client.pem', key: 'env:OTLP_CLIENT_KEY' }
          }
        }
      }
    `)
    const config = await loadConfig(configPath)
    expect(config.otlp?.export?.tls).toEqual({
      ca: 'file:/etc/apiscope/ca.pem',
      cert: 'file:/etc/apiscope/client.pem',
      key: 'env:OTLP_CLIENT_KEY'
    })
  })

  it('reports the exact path when an otlp export client certificate has no key', async () => {
    const configPath = writeConfig(`
      export default {
        otlp: { export: { endpoint: 'https://otel.internal:4317', protocol: 'grpc', tls: { cert: 'file:/etc/apiscope/client.pem' } } }
      }
    `)
    await expect(loadConfig(configPath)).rejects.toThrow(/otlp\.export\.tls/)
  })
})
