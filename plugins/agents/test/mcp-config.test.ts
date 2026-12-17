import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { addProject } from '@gouda/server/test/helpers.ts'
import { initRepo } from '@gouda/server/test/repos.ts'
import { bootService, type TestService } from '@gouda/server/testkit'
import type { McpServers } from '../src/contract/mcp.ts'
import { maskSecrets, mcpConfigScopes, summariseServers } from '../src/server/mcp-config.ts'
import { agentsPlugin } from '../src/server/plugin.ts'
import type { AgentTool } from '../src/server/tools.ts'
import { noClaude } from './support.ts'

let svc: TestService | undefined
afterEach(async () => {
  await svc?.close()
  svc = undefined
})

test('a server reads as Claude starts or reaches it, and whether it is on', () => {
  expect(summariseServers({
    playwright: { command: 'npx', args: ['@playwright/mcp@latest'] },
    linear: { type: 'http', url: 'https://mcp.linear.app/mcp', headers: { Authorization: 'Bearer abc123' } },
    old: { command: 'old-server', disabled: true },
    broken: { args: ['nothing to run'] },
    junk: 'not a server',
  })).toEqual([
    { name: 'playwright', transport: 'stdio', status: 'enabled', command: 'npx @playwright/mcp@latest' },
    { name: 'linear', transport: 'http', status: 'enabled', url: 'https://mcp.linear.app/mcp', headers: { Authorization: 'Bear••••' } },
    { name: 'old', transport: 'stdio', status: 'disabled', command: 'old-server' },
    { name: 'broken', transport: 'unknown', status: 'invalid' },
    { name: 'junk', transport: 'unknown', status: 'invalid' },
  ])
  expect(summariseServers(null)).toEqual([])
})

test('a value whose name or shape says secret is hidden, and the rest are shown', () => {
  expect(maskSecrets({ GITHUB_TOKEN: 'ghp_abcdefgh', API_KEY: 'xyz', DEBUG: '1', OTHER: 'sk-live-123', PORT: 8080 }))
    .toEqual({ GITHUB_TOKEN: 'ghp_••••', API_KEY: '••••', DEBUG: '1', OTHER: 'sk-l••••', PORT: '8080' })
})

test("a folder's sessions get the user's servers, the local ones for that folder, and the project's", async () => {
  const config = await mkdtemp(join(tmpdir(), 'gouda-claude-'))
  const folder = await mkdtemp(join(tmpdir(), 'gouda-repo-'))
  await writeFile(join(config, '.claude.json'), JSON.stringify({
    mcpServers: { playwright: { command: 'npx', args: ['@playwright/mcp@latest'] } },
    projects: { [folder]: { mcpServers: { db: { command: 'db-mcp', env: { DB_PASSWORD: 'hunter22' } } } }, '/elsewhere': { mcpServers: { other: { command: 'x' } } } },
  }))
  await writeFile(join(folder, '.mcp.json'), '{ not json')
  expect(await mcpConfigScopes(folder, { CLAUDE_CONFIG_DIR: config })).toEqual([
    { scope: 'user', file: join(config, '.claude.json'), servers: [{ name: 'playwright', transport: 'stdio', status: 'enabled', command: 'npx @playwright/mcp@latest' }] },
    { scope: 'local', file: join(config, '.claude.json'), servers: [{ name: 'db', transport: 'stdio', status: 'enabled', command: 'db-mcp', env: { DB_PASSWORD: 'hunt••••' } }] },
    { scope: 'project', file: join(folder, '.mcp.json'), servers: [], error: 'This file isn’t valid JSON, so Claude can’t load its servers.' },
  ])
  expect(await mcpConfigScopes(folder, { HOME: await mkdtemp(join(tmpdir(), 'gouda-home-')) })).toMatchObject([
    { scope: 'user', servers: [] }, { scope: 'local', servers: [] }, { scope: 'project', servers: [] },
  ])
})

test("a worktree lists Gouda's own server and tools beside the ones Claude Code's config gives it", async () => {
  const config = await mkdtemp(join(tmpdir(), 'gouda-claude-'))
  await writeFile(join(config, '.claude.json'), JSON.stringify({ mcpServers: { playwright: { command: 'npx' } } }))
  const lookup = { name: 'lookup', approval: 'auto' } as unknown as AgentTool
  svc = await bootService({ env: { ...process.env, CLAUDE_CONFIG_DIR: config }, plugins: [agentsPlugin({ listClaudeSessions: async () => [], tools: [lookup], claude: noClaude })] })
  const project = await addProject(svc, await initRepo())
  const worktree = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  await writeFile(join(worktree.path, '.mcp.json'), JSON.stringify({ mcpServers: { api: { type: 'http', url: 'http://localhost:4000/mcp' } } }))
  const listed = (await svc.get(`/v1/worktrees/${worktree.id}/mcp-servers`)).body as McpServers
  expect(listed.gouda).toEqual({ name: 'gouda', tools: ['worktree_context', 'worktree_create', 'mark_unread', 'lookup'] })
  expect(listed.scopes.map((s) => [s.scope, s.servers.map((server) => server.name)])).toEqual([['user', ['playwright']], ['local', []], ['project', ['api']]])
})
