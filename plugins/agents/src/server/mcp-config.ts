// Adapted from acorn's MCP config inspector (packages/protocol/src/integrations/mcp.ts @ 4311a678e): reads
// the MCP servers Claude Code's own config gives a folder's sessions, hiding secrets before they leave.
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { McpConfigScope, McpServerSummary } from '../contract/mcp.ts'

const SECRET_KEY = /(TOKEN|SECRET|KEY|PASSWORD|CREDENTIAL|AUTHORIZATION)S?$/i
const SECRET_VALUE = /^(sk-|ghp_|gho_|ghs_|github_pat_|xox[bapsr]?-|Bearer\s)/i

const masked = (value: string): string => (value.length <= 4 ? '••••' : `${value.slice(0, 4)}••••`)

/** The values, with any whose name or value looks like a credential cut to its first four characters. */
export function maskSecrets(values: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(Object.entries(values).map(([key, raw]) => {
    const value = typeof raw === 'string' ? raw : String(raw)
    return [key, SECRET_KEY.test(key) || SECRET_VALUE.test(value) ? masked(value) : value]
  }))
}

/** The servers in a config's `mcpServers`, each read for how Claude reaches it and whether it's on. */
export function summariseServers(servers: unknown): McpServerSummary[] {
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return []
  return Object.entries(servers as Record<string, unknown>).map(([name, raw]): McpServerSummary => {
    if (!raw || typeof raw !== 'object') return { name, transport: 'unknown', status: 'invalid' }
    const s = raw as Record<string, unknown>
    const url = typeof s.url === 'string' ? s.url : undefined
    const command = typeof s.command === 'string' ? s.command : undefined
    const args = Array.isArray(s.args) ? s.args.filter((a): a is string => typeof a === 'string') : []
    const transport = url || s.type === 'http' || s.type === 'sse' ? 'http' : command ? 'stdio' : 'unknown'
    const disabled = s.disabled === true || s.enabled === false
    return {
      name,
      transport,
      status: transport === 'unknown' ? 'invalid' : disabled ? 'disabled' : 'enabled',
      ...(command ? { command: [command, ...args].join(' ') } : {}),
      ...(url ? { url } : {}),
      ...(s.env && typeof s.env === 'object' ? { env: maskSecrets(s.env as Record<string, unknown>) } : {}),
      ...(s.headers && typeof s.headers === 'object' ? { headers: maskSecrets(s.headers as Record<string, unknown>) } : {}),
    }
  })
}

type Read = { doc: Record<string, unknown> | null; error?: string }

async function readJson(file: string): Promise<Read> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch {
    return { doc: null }
  }
  try {
    const doc: unknown = JSON.parse(text)
    return { doc: doc && typeof doc === 'object' && !Array.isArray(doc) ? (doc as Record<string, unknown>) : {} }
  } catch {
    return { doc: null, error: 'This file isn’t valid JSON, so Claude can’t load its servers.' }
  }
}

/** Where Claude Code keeps its own config: in `CLAUDE_CONFIG_DIR` when that's set, else the home folder. */
export const claudeConfigFile = (env: NodeJS.ProcessEnv): string => join(env.CLAUDE_CONFIG_DIR || env.HOME || homedir(), '.claude.json')

/**
 * The MCP servers Claude Code's config gives sessions in `folder`: the user's, from `~/.claude.json`; the local ones
 * kept there for the folder alone; and the project's, from the folder's `.mcp.json`. Each scope is listed, with no
 * servers when its file has none or isn't there.
 */
export async function mcpConfigScopes(folder: string, env: NodeJS.ProcessEnv): Promise<McpConfigScope[]> {
  const home = claudeConfigFile(env)
  const project = join(folder, '.mcp.json')
  const [user, shared] = await Promise.all([readJson(home), readJson(project)])
  const projects = user.doc?.projects
  const local = projects && typeof projects === 'object' ? (projects as Record<string, { mcpServers?: unknown } | undefined>)[folder] : undefined
  const scope = (scope: McpConfigScope['scope'], file: string, read: Read, servers: unknown): McpConfigScope =>
    ({ scope, file, servers: summariseServers(servers), ...(read.error ? { error: read.error } : {}) })
  return [
    scope('user', home, user, user.doc?.mcpServers),
    scope('local', home, user, local?.mcpServers),
    scope('project', project, shared, shared.doc?.mcpServers),
  ]
}
