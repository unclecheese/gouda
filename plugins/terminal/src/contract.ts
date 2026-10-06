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
