import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import { addProject } from '@gouda/server/test/helpers.ts'
import { initRepo } from '@gouda/server/test/repos.ts'
import { bootService, type TestService } from '@gouda/server/testkit'
import type { ApiSaveRequest } from '../src/contract.ts'
import { apiPlugin, type ApiPluginOptions } from '../src/server/plugin.ts'

export async function bootWithApi(options: ApiPluginOptions & { dataDir?: string; dataKey?: string } = {}): Promise<TestService> {
  const { dataDir, dataKey, ...plugin } = options
  return bootService({ plugins: [apiPlugin(plugin)], dataDir, ...(dataKey ? { dataKey } : {}) })
}

export async function primaryWorktree(svc: TestService): Promise<{ project: Project; worktree: Worktree }> {
  const project = await addProject(svc, await initRepo())
  const worktree = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  return { project, worktree }
}

export const request = (over: Partial<ApiSaveRequest> = {}): ApiSaveRequest => ({
  name: 'List users', folder: '', scope: 'project', method: 'GET', url: 'http://localhost/users', headers: [], bodyMode: 'none', body: '', auth: { mode: 'none' }, vars: {}, ...over,
})

/** What the echo server heard. */
export type Echo = { method: string; url: string; headers: Record<string, string>; body: string }

/** A local HTTP server. By default it answers every request with what it heard, as JSON. */
export async function echoServer(handle?: (req: IncomingMessage, res: ServerResponse, body: string) => void): Promise<{ url: string; close(): Promise<void> }> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      if (handle) return handle(req, res, body)
      res.writeHead(200, { 'content-type': 'application/json', 'x-served-by': 'echo' })
      res.end(JSON.stringify({ method: req.method!, url: req.url!, headers: req.headers as Record<string, string>, body } satisfies Echo))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise((resolve) => {
      server.closeAllConnections()
      server.close(() => resolve())
    }),
  }
}
