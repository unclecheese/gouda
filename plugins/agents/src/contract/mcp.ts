/** One MCP server a config file names, with any secret values in its environment and headers hidden. */
export type McpServerSummary = {
  name: string
  transport: 'stdio' | 'http' | 'unknown'
  status: 'enabled' | 'disabled' | 'invalid'
  /** The command with its arguments, for a server Claude starts. */
  command?: string
  url?: string
  env?: Record<string, string>
  headers?: Record<string, string>
}

/** Where Claude Code keeps an MCP server: for you everywhere, for you in one folder, or in the project for everyone. */
export type McpScope = 'user' | 'local' | 'project'

/** The servers one scope gives a worktree's sessions, from the file that holds them. */
export type McpConfigScope = {
  scope: McpScope
  file: string
  servers: McpServerSummary[]
  /** Why the file couldn't be read, when it's there but broken. */
  error?: string
}

/** The MCP servers a worktree's Claude sessions load: Gouda's own, and those in Claude Code's config. */
export type McpServers = { gouda: { name: string; tools: string[] }; scopes: McpConfigScope[] }
