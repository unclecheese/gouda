import type { SourceItem, SourceScope } from '@gouda/plugin-sources/contract.ts'
import type { LinearIssueSummary, LinearStateType } from '../contract.ts'
import { ACTIVE, termsOf } from './terms.ts'

/** Teams are mapped beside projects, told apart by this prefix on their ids. */
export const TEAM_PREFIX = 'team:'

export const SCOPES_QUERY = 'query Scopes { teams(first: 250) { nodes { id name } } projects(first: 250) { nodes { id name } } }'

// Labels stay capped at 10: 250 issues with 50 labels each goes over Linear's 10,000-point complexity limit.
export const ISSUES_QUERY = `query Issues($filter: IssueFilter, $after: String) {
  issues(filter: $filter, first: 250, after: $after, orderBy: updatedAt) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id identifier title url branchName priority priorityLabel updatedAt
      state { name type color } assignee { name } labels(first: 10) { nodes { name color } }
    }
  }
}`

export type ScopesData = { teams: { nodes: Array<{ id: string; name: string }> }; projects: { nodes: Array<{ id: string; name: string }> } }

export type IssueNode = {
  id: string
  identifier: string
  title: string
  url: string
  branchName: string
  priority: number
  priorityLabel: string
  updatedAt: string
  state: { name: string; type: string; color: string }
  assignee: { name: string } | null
  labels: { nodes: Array<{ name: string; color: string }> }
}

export type IssuesData = { issues: { nodes: IssueNode[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } }

const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name)

export const scopesOf = (data: ScopesData): SourceScope[] => [
  ...[...data.teams.nodes].sort(byName).map((team) => ({ id: `${TEAM_PREFIX}${team.id}`, label: `${team.name} (team)` })),
  ...[...data.projects.nodes].sort(byName).map((project) => ({ id: project.id, label: project.name })),
]

export const IDENTIFIER = /^([a-z][a-z0-9]*)-(\d+)$/i
const IN_TEXT = /(?<![a-z0-9])([a-z][a-z0-9]*)-(\d+)(?![a-z0-9])/gi

/** The issue identifiers in `text`, in order, such as `ENG-42` in the branch `ada/eng-42-fix-login`. */
export const refsIn = (text: string): string[] =>
  [...new Set([...text.matchAll(IN_TEXT)].map((match) => `${match[1]!.toUpperCase()}-${Number(match[2])}`))]
const NUMBER = /^#?(\d+)$/

/** Issues in any of the mapped teams or projects. */
function scopeFilter(scopes: string[]) {
  const teams = scopes.filter((id) => id.startsWith(TEAM_PREFIX)).map((id) => id.slice(TEAM_PREFIX.length))
  const projects = scopes.filter((id) => !id.startsWith(TEAM_PREFIX))
  return {
    or: [
      ...(teams.length ? [{ team: { id: { in: teams } } }] : []),
      ...(projects.length ? [{ project: { id: { in: projects } } }] : []),
    ],
  }
}

/**
 * The issues of the team with `key` whose number is one of `numbers`. Inside an `or`, Linear finds the whole team for an
 * object holding both fields, so they're joined by an explicit `and`.
 */
const teamNumbers = (key: string, numbers: number[]) => ({ and: [{ team: { key: { eqIgnoreCase: key } } }, { number: numbers.length === 1 ? { eq: numbers[0] } : { in: numbers } }] })

/** A title match, or a team key and number (`ENG-42`), or a number alone (`#42`). */
function searchFilter(query: string) {
  const identifier = IDENTIFIER.exec(query)
  const number = NUMBER.exec(query)
  return {
    or: [
      { title: { containsIgnoreCase: query } },
      ...(identifier ? [teamNumbers(identifier[1]!, [Number(identifier[2])])] : []),
      ...(number ? [{ number: { eq: Number(number[1]) } }] : []),
    ],
  }
}

/**
 * The issues in `scopes` that `query`'s terms ask for, as `termsOf` reads them: any whose title matches its text, or
 * only the active ones when it has no text and doesn't say which states.
 */
export function issuesFilter(scopes: string[], query = '') {
  const { clauses, text, stated } = termsOf(query)
  return { and: [scopeFilter(scopes), ...(text ? [searchFilter(text)] : []), ...clauses, ...(text || stated ? [] : [ACTIVE])] }
}

/** The active issues in `scopes` assigned to whoever the key belongs to. */
export const myIssuesFilter = (scopes: string[]) => ({ and: [scopeFilter(scopes), { assignee: { isMe: { eq: true } } }, ACTIVE] })

/** The issues with these identifiers, one clause per team key, or null when none is an identifier. */
export function lookupFilter(identifiers: string[]) {
  const numbers = new Map<string, Set<number>>()
  for (const identifier of identifiers) {
    const match = IDENTIFIER.exec(identifier.trim())
    if (!match) continue
    const key = match[1]!.toUpperCase()
    numbers.set(key, (numbers.get(key) ?? new Set()).add(Number(match[2])))
  }
  if (!numbers.size) return null
  return { or: [...numbers].map(([key, found]) => teamNumbers(key, [...found])) }
}

export function issueItem(connectionId: string, node: IssueNode): SourceItem<LinearIssueSummary> {
  return {
    provider: 'linear',
    connectionId,
    identifier: node.identifier,
    title: node.title,
    url: node.url,
    summary: {
      id: node.id,
      identifier: node.identifier,
      title: node.title,
      url: node.url,
      branchName: node.branchName,
      priority: node.priority,
      priorityLabel: node.priorityLabel,
      updatedAt: Date.parse(node.updatedAt),
      state: { ...node.state, type: node.state.type as LinearStateType },
      assignee: node.assignee?.name ?? null,
      labels: node.labels.nodes,
    },
  }
}

/** Urgent to low, then no priority, then the most recently updated first. */
export function compareIssues({ summary: left }: SourceItem<LinearIssueSummary>, { summary: right }: SourceItem<LinearIssueSummary>): number {
  const rank = (priority: number) => (priority === 0 ? 5 : priority)
  return rank(left.priority) - rank(right.priority) || right.updatedAt - left.updatedAt
}
