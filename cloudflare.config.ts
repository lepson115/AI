import { bindings, defineConfig } from 'cf/config'
import * as entrypoint from './src/index.ts' with { type: 'cf-worker' }

export default defineConfig({
  worker: {
    name: 'test',
    compatibilityDate: '2026-12-08',
    entrypoint,
    env: {
      DB: bindings.d1({ id: '34333147-4c5a-4ba4-826f-cd1bbd520d9e' }),
      AI: bindings.ai(),
    }
  }
})