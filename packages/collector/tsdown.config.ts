import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/index.ts', 'src/testing/store-conformance.ts'],
  format: ['esm', 'cjs'],
  dts: true,
  outExtensions: ({ format }) => ({ js: format === 'cjs' ? '.cjs' : '.js' }),
  clean: true,
  shims: true
})
