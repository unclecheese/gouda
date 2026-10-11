import { bootService, type TestService } from '@gouda/server/testkit'
import type { SourceConnection } from '@gouda/plugin-sources/contract.ts'
import { sourcesPlugin } from '@gouda/plugin-sources/server/plugin.ts'
import { linearSource } from '../src/server/source.ts'
import { stubLinear } from './stub-linear.ts'

export type StubLinear = Awaited<ReturnType<typeof stubLinear>>

/** A service with the sources plugin and Linear pointed at a fresh stub, nothing connected yet. */
export async function bootLinear(options: { dataDir?: string; stub?: StubLinear } = {}) {
  const linear = options.stub ?? await stubLinear()
  const svc: TestService = await bootService({ dataDir: options.dataDir, plugins: [sourcesPlugin({ providers: [linearSource({ apiBase: linear.base })] })] })
  return {
    svc,
    linear,
    async close() {
      await svc.close()
      if (!options.stub) await linear.close()
    },
  }
}

/** Connects a Linear workspace with `key`, which the stub must accept. */
export async function connectLinear(svc: TestService, key = 'lin_api_acme'): Promise<SourceConnection> {
  const res = await svc.post('/v1/sources/connections', { provider: 'linear', fields: { key } })
  if (res.status !== 201) throw new Error(JSON.stringify(res.body))
  return res.body as SourceConnection
}
