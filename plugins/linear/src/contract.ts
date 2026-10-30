/** Linear's workflow state types. */
export type LinearStateType = 'triage' | 'backlog' | 'unstarted' | 'started' | 'completed' | 'canceled' | 'duplicate'

export type LinearState = { name: string; type: LinearStateType; color: string }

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
  state: LinearState
  assignee: string | null
  labels: Array<{ name: string; color: string }>
}

/** Another issue an issue points at: its parent, a sub-issue, or one end of a relation. */
export type LinearRelatedIssue = { identifier: string; title: string; state: LinearState | null }

/** How two issues are linked, read from the open issue's side, such as `Blocked by`. */
export type LinearRelation = { id: string; label: string; issue: LinearRelatedIssue }

export type LinearAttachment = { id: string; title: string; subtitle: string | null; url: string; source: string | null }

/** A comment, or with `parentId`, a reply to one. */
export type LinearComment = { id: string; author: string | null; body: string; createdAt: number; parentId: string | null }

export type LinearActivityKind = 'created' | 'state' | 'assignee' | 'label' | 'title'

/** One change in an issue's history, such as `moved from Todo to In Progress`. */
export type LinearActivity = { id: string; kind: LinearActivityKind; actor: string | null; text: string; createdAt: number; color: string | null }

/** A Linear issue read in full: a `SourceDetail`'s detail. */
export type LinearIssueDetail = LinearIssueSummary & {
  description: string | null
  createdAt: number
  creator: string | null
  estimate: number | null
  /** A date alone, `2026-10-31`. */
  dueDate: string | null
  team: { key: string; name: string } | null
  project: string | null
  /** The teams and projects it's in, as a Gouda project maps them. */
  scopeIds: string[]
  cycle: { number: number; endsAt: number | null } | null
  attachments: LinearAttachment[]
  parent: LinearRelatedIssue | null
  children: LinearRelatedIssue[]
  relations: LinearRelation[]
  comments: LinearComment[]
  activity: LinearActivity[]
}
