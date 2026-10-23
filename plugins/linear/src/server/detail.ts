import type { SourceDetail } from '@gouda/plugin-sources/contract.ts'
import type { LinearActivity, LinearIssueDetail, LinearIssueSummary, LinearRelatedIssue, LinearRelation, LinearState, LinearStateType } from '../contract.ts'
import { IDENTIFIER, issueItem, TEAM_PREFIX, type IssueNode } from './issues.ts'

const RELATED = 'identifier title state { name type color }'

export const DETAIL_QUERY = `query IssueDetail($filter: IssueFilter) {
  issues(filter: $filter, first: 1) {
    nodes {
      id identifier title url description branchName priority priorityLabel estimate dueDate createdAt updatedAt
      state { name type color } assignee { name } creator { name }
      team { id key name } project { id name } cycle { number endsAt }
      labels(first: 50) { nodes { id name color } }
      attachments(first: 25) { nodes { id title subtitle url sourceType } }
      parent { ${RELATED} }
      children(first: 50) { nodes { ${RELATED} } }
      relations(first: 25) { nodes { id type relatedIssue { ${RELATED} } } }
      inverseRelations(first: 25) { nodes { id type issue { ${RELATED} } } }
      comments(first: 50) { nodes { id body createdAt user { name } parent { id } } }
      history(first: 50) {
        nodes {
          id createdAt actor { name } botActor { name }
          fromState { name } toState { name color }
          fromAssignee { name } toAssignee { name }
          addedLabelIds removedLabelIds fromTitle toTitle
        }
      }
    }
  }
}`

/** Who the key is, and the states the issue's team has, so an update can name them by id. */
export const UPDATE_TARGETS_QUERY = `query UpdateTargets($id: String!) {
  viewer { id }
  issue(id: $id) { state { type } team { states { nodes { id name type position } } } }
}`

export const UPDATE_MUTATION = `mutation IssueUpdate($id: String!, $input: IssueUpdateInput!) {
  issueUpdate(id: $id, input: $input) { success issue { state { name } assignee { name } } }
}`

export const COMMENT_MUTATION = 'mutation CommentCreate($input: CommentCreateInput!) { commentCreate(input: $input) { success } }'

type RelatedNode = { identifier: string; title: string; state: { name: string; type: string; color: string } | null }

type HistoryNode = {
  id: string
  createdAt: string
  actor: { name: string } | null
  botActor: { name: string } | null
  fromState: { name: string } | null
  toState: { name: string; color: string } | null
  fromAssignee: { name: string } | null
  toAssignee: { name: string } | null
  addedLabelIds: string[] | null
  removedLabelIds: string[] | null
  fromTitle: string | null
  toTitle: string | null
}

export type DetailNode = Omit<IssueNode, 'labels'> & {
  description: string | null
  estimate: number | null
  dueDate: string | null
  createdAt: string
  creator: { name: string } | null
  team: { id: string; key: string; name: string } | null
  project: { id: string; name: string } | null
  cycle: { number: number; endsAt: string | null } | null
  labels: { nodes: Array<{ id: string; name: string; color: string }> }
  attachments: { nodes: Array<{ id: string; title: string | null; subtitle: string | null; url: string; sourceType: string | null }> }
  parent: RelatedNode | null
  children: { nodes: RelatedNode[] }
  relations: { nodes: Array<{ id: string; type: string; relatedIssue: RelatedNode | null }> }
  inverseRelations: { nodes: Array<{ id: string; type: string; issue: RelatedNode | null }> }
  comments: { nodes: Array<{ id: string; body: string; createdAt: string; user: { name: string } | null; parent: { id: string } | null }> }
  history: { nodes: HistoryNode[] }
}

export type DetailData = { issues: { nodes: DetailNode[] } }

/** The filter that finds `ENG-42` by its team key and number, or null when it isn't an identifier. */
export function identifierFilter(identifier: string) {
  const match = IDENTIFIER.exec(identifier)
  return match ? { team: { key: { eqIgnoreCase: match[1] } }, number: { eq: Number(match[2]) } } : null
}

const stateOf = (state: RelatedNode['state']): LinearState | null => state && { ...state, type: state.type as LinearStateType }

const related = (node: RelatedNode): LinearRelatedIssue => ({ identifier: node.identifier, title: node.title, state: stateOf(node.state) })

// Linear keeps one record per link, on `relations` of the issue it starts from and `inverseRelations` of
// the other, so each is read from this issue's side.
const FORWARD: Record<string, string> = { blocks: 'Blocks', duplicate: 'Duplicate of', related: 'Related' }
const INVERSE: Record<string, string> = { blocks: 'Blocked by', duplicate: 'Duplicated by', related: 'Related' }

function relationsOf(node: DetailNode): LinearRelation[] {
  return [
    ...node.relations.nodes.flatMap((rel) => rel.relatedIssue ? [{ id: rel.id, label: FORWARD[rel.type] ?? 'Related', issue: related(rel.relatedIssue) }] : []),
    ...node.inverseRelations.nodes.flatMap((rel) => rel.issue && INVERSE[rel.type] ? [{ id: rel.id, label: INVERSE[rel.type]!, issue: related(rel.issue) }] : []),
  ]
}

/** Creation, then each state, assignee, label and title change, oldest first. One history entry can hold several. */
function activityOf(node: DetailNode): LinearActivity[] {
  const labels = new Map(node.labels.nodes.map((label) => [label.id, label.name]))
  const entries: LinearActivity[] = [
    { id: 'created', kind: 'created', actor: node.creator?.name ?? null, text: 'created the issue', createdAt: Date.parse(node.createdAt), color: null },
  ]
  for (const change of node.history.nodes) {
    const actor = change.actor?.name ?? change.botActor?.name ?? null
    const createdAt = Date.parse(change.createdAt)
    const push = (kind: LinearActivity['kind'], text: string, color: string | null = null) =>
      entries.push({ id: `${change.id}:${entries.length}`, kind, actor, text, createdAt, color })
    if (change.toState) push('state', change.fromState ? `moved from ${change.fromState.name} to ${change.toState.name}` : `moved to ${change.toState.name}`, change.toState.color)
    if (change.toAssignee) push('assignee', change.toAssignee.name === actor ? 'self-assigned the issue' : `assigned to ${change.toAssignee.name}`)
    else if (change.fromAssignee) push('assignee', 'unassigned the issue')
    for (const id of change.addedLabelIds ?? []) push('label', labels.has(id) ? `added label ${labels.get(id)}` : 'added a label')
    for (const id of change.removedLabelIds ?? []) push('label', labels.has(id) ? `removed label ${labels.get(id)}` : 'removed a label')
    if (change.fromTitle && change.toTitle) push('title', 'changed the title')
  }
  return entries.sort((a, b) => a.createdAt - b.createdAt)
}

export function issueDetail(connectionId: string, node: DetailNode): SourceDetail<LinearIssueDetail, LinearIssueSummary> {
  const labels = node.labels.nodes.map(({ name, color }) => ({ name, color }))
  const item = issueItem(connectionId, { ...node, labels: { nodes: labels.slice(0, 10) } })
  return {
    ...item,
    detail: {
      ...item.summary,
      labels,
      description: node.description?.trim() || null,
      createdAt: Date.parse(node.createdAt),
      creator: node.creator?.name ?? null,
      estimate: node.estimate ?? null,
      dueDate: node.dueDate ?? null,
      team: node.team && { key: node.team.key, name: node.team.name },
      project: node.project?.name ?? null,
      scopeIds: [...(node.team ? [`${TEAM_PREFIX}${node.team.id}`] : []), ...(node.project ? [node.project.id] : [])],
      cycle: node.cycle && { number: node.cycle.number, endsAt: node.cycle.endsAt ? Date.parse(node.cycle.endsAt) : null },
      attachments: node.attachments.nodes.filter((a) => a.url).map((a) => ({ id: a.id, title: a.title || a.url, subtitle: a.subtitle, url: a.url, source: a.sourceType })),
      parent: node.parent && related(node.parent),
      children: node.children.nodes.map(related),
      relations: relationsOf(node),
      comments: node.comments.nodes
        .map((comment) => ({ id: comment.id, author: comment.user?.name ?? null, body: comment.body, createdAt: Date.parse(comment.createdAt), parentId: comment.parent?.id ?? null }))
        .sort((a, b) => a.createdAt - b.createdAt),
      activity: activityOf(node),
    },
  }
}
