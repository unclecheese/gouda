/** Linear's workflow state types. */
export type LinearStateType = 'triage' | 'backlog' | 'unstarted' | 'started' | 'completed' | 'canceled'

/** A Linear issue in a list: a `SourceItem`'s summary. */
export type LinearIssueSummary = {
  /** Linear's UUID for the issue, which its API keys on. */
  id: string
  identifier: string
  title: string
  url: string
  branchName: string
  /** 0 for none, then 1 urgent to 4 low. */
  priority: number
  priorityLabel: string
  updatedAt: number
  state: { name: string; type: LinearStateType; color: string }
  assignee: string | null
  labels: Array<{ name: string; color: string }>
}
