export type Terminal = {
  id: string
  worktreeId: string
  title: string
  exited: boolean
  createdAt: number
}

/** Text frames the renderer sends down a terminal stream. Output comes back as binary frames. */
export type TerminalInput = { type: 'input'; data: string } | { type: 'resize'; cols: number; rows: number }

/** Text frames the service sends up a terminal stream. */
export type TerminalNotice = { type: 'exit'; code: number }

/** How the Dev server tool finds the server's URL: from Gouda's port, from the server's own output, or as given. */
export type DevServerUrlMode = 'port' | 'detect' | 'fixed' | 'command'

/**
 * A project's dev server. `url` is the whole URL in fixed mode, and a path after the port in port mode. In command mode,
 * `urlCommand` runs in the worktree with its port as the server's command has it, and the last line it prints is the URL.
 */
export type DevServerSettings = {
  command: string
  urlMode: DevServerUrlMode
  url: string
  urlCommand: string
  readyPath: string
  readyTimeoutSeconds: number
}

export const DEFAULT_DEV_SERVER_SETTINGS: DevServerSettings = { command: '', urlMode: 'port', url: '', urlCommand: '', readyPath: '/', readyTimeoutSeconds: 60 }
export const MIN_READY_TIMEOUT_SECONDS = 1
export const MAX_READY_TIMEOUT_SECONDS = 600

export type DevServerState = 'stopped' | 'starting' | 'ready' | 'failed' | 'crashed'

/**
 * A worktree's dev server, and the payload of `dev-server:changed`. `terminalId` is the unlisted terminal it runs in,
 * kept after a failure or crash so its output can still be read. `error` says why it failed or crashed, and `tail`
 * is the end of its output then.
 */
export type DevServerStatus = {
  worktreeId: string
  state: DevServerState
  url: string | null
  port: number | null
  terminalId: string | null
  exitCode: number | null
  error: string | null
  tail: string | null
}

/** Payload of `dev-server:configured`, and its route: the projects that have a dev server command. */
export type DevServerConfigured = string[]
