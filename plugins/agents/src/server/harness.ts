import { createRequire } from 'node:module'
import { findOnPath } from '@gouda/server/child-env.ts'

export type AcpLaunch = { file: string; args: string[]; env: Record<string, string> }

const nodeRequire = createRequire(import.meta.url)

export class HarnessUnavailable extends Error {}

/**
 * Claude Code drops an HTTP MCP request after a minute unless `MCP_TOOL_TIMEOUT` is set, which cuts off
 * Gouda's tools that wait on the user or a worktree's setup. This is the CLI's own default for a whole
 * tool call, so only the HTTP limit changes.
 */
const MCP_TOOL_TIMEOUT_MS = '100000000'

/**
 * Claude Code through Zed's ACP adapter, which drives the user's own `claude` CLI. The adapter runs
 * under the service's Node; `CLAUDE_CODE_EXECUTABLE` tells it where the CLI is.
 */
export function claudeLaunch(env: NodeJS.ProcessEnv, claudePath: string | null): AcpLaunch {
  const executable = findOnPath(claudePath || 'claude', env)
  if (!executable) {
    throw new HarnessUnavailable(
      claudePath
        ? `The Claude CLI at ${claudePath} wasn't found. Check the path in Settings.`
        : "The `claude` CLI isn't on your PATH. Install Claude Code, or set its path in Settings.",
    )
  }
  let adapter: string
  try {
    adapter = nodeRequire.resolve('@agentclientprotocol/claude-agent-acp/dist/index.js')
  } catch {
    throw new HarnessUnavailable('The Claude ACP adapter is missing from this build.')
  }
  return {
    file: process.execPath,
    args: [adapter],
    env: { CLAUDE_CODE_EXECUTABLE: executable, ...(env.MCP_TOOL_TIMEOUT ? {} : { MCP_TOOL_TIMEOUT: MCP_TOOL_TIMEOUT_MS }) },
  }
}
