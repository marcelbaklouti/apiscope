import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const honoV4Root = fileURLToPath(new URL('./node_modules/hono-v4', import.meta.url))

export default defineConfig({
  test: {
    projects: [
      { test: { name: 'hono-v5', include: ['test/**/*.test.ts'] } },
      {
        resolve: {
          alias: [
            { find: /^hono$/, replacement: `${honoV4Root}/dist/index.js` },
            { find: /^hono\/http-exception$/, replacement: `${honoV4Root}/dist/http-exception.js` },
            { find: /^hono\/(.*)$/, replacement: `${honoV4Root}/dist/helper/$1/index.js` }
          ]
        },
        test: { name: 'hono-v4', include: ['test/**/*.test.ts'] }
      }
    ]
  }
})
