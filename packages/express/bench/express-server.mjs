import express from 'express'
import { apiscopeExpress } from '../dist/index.js'

const app = express()
if (process.env.BENCH_WITH_ADAPTER === 'true') {
  app.use(apiscopeExpress({ appName: 'bench', collectorUrl: process.env.BENCH_COLLECTOR_URL, enabled: true }))
}
app.get('/api/users/:id', (request, response) => {
  response.json({ id: request.params.id, name: 'Ada', roles: ['admin', 'editor'] })
})
const server = app.listen(0, '127.0.0.1', () => process.send({ type: 'listening', port: server.address().port }))
process.on('message', (message) => {
  if (message.type === 'cpu') process.send({ type: 'cpu', usage: process.cpuUsage() })
  if (message.type === 'close') server.close(() => process.exit(0))
})
