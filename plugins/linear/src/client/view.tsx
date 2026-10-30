import { Show } from 'solid-js'
import { relativeAge } from '@gouda/ui/age.ts'
import { Icon } from '@gouda/ui/kit.tsx'
import type { SourceItem } from '@gouda/plugin-sources/contract.ts'
import type { SourceRef, SourceView } from '@gouda/plugin-sources/client/view.ts'
import type { LinearIssueSummary } from '../contract.ts'
import { LinearDetail, LinearStatus } from './IssueDetail.tsx'
import { stateIcon } from './states.ts'
import './linear.css'

/** A Linear issue in a list: its state, title, identifier, priority, assignee and when it last changed. */
export function LinearRow(props: { item: SourceItem; workspace: string | null }) {
  const issue = () => props.item.summary as LinearIssueSummary
  return (
    <span class="lin-row">
      <span class="lin-row-line">
        <span class="lin-state" title={issue().state.name} style={{ color: issue().state.color }}>
          <Icon name={stateIcon(issue().state.type)} size={13} />
        </span>
        <span class="lin-title">{issue().title}</span>
      </span>
      <span class="lin-meta">
        <span class="lin-identifier">{issue().identifier}</span>
        <Show when={props.workspace}>{(name) => <span class="lin-workspace">{name()}</span>}</Show>
        <Show when={issue().priority > 0}><span>{issue().priorityLabel}</span></Show>
        <Show when={issue().assignee}>{(name) => <span>{name()}</span>}</Show>
        <span>{relativeAge(issue().updatedAt)}</span>
      </span>
    </span>
  )
}

const ISSUE_URL = /(?:https?:\/\/)?linear\.app\/([\w-]+)\/issue\/([a-z][a-z0-9]*-\d+)/gi

/** The Linear issues `text` links to, once each, as `linear.app/<workspace>/issue/ENG-42…`. */
export function linearRefs(text: string): SourceRef[] {
  const refs = new Map<string, SourceRef>()
  for (const [, workspace, identifier] of text.matchAll(ISSUE_URL)) {
    const url = `https://linear.app/${workspace}/issue/${identifier!.toUpperCase()}`
    if (!refs.has(url.toLowerCase())) refs.set(url.toLowerCase(), { identifier: identifier!.toUpperCase(), url })
  }
  return [...refs.values()]
}

export const linearView: SourceView = {
  provider: 'linear',
  label: 'Linear',
  empty: 'No open issues in the linked Linear projects.',
  searchPlaceholder: 'Search by title, or ENG-42, #42 or ENG-',
  startsClaude: true,
  Row: LinearRow,
  Status: LinearStatus,
  Detail: LinearDetail,
  refsIn: linearRefs,
  terms: {
    hint: (
      <>
        Search terms, such as <code>assignee:@me is:started</code>, <code>label:"Tech debt" priority:high</code> or <code>cycle:current no:assignee</code>.
        Also <code>creator:</code>, <code>state:</code>, <code>project:</code> and <code>team:</code>, a team's key and a dash such as <code>ENG-</code> for its issues, and
        words to find in titles. Leave it empty for every open issue.
      </>
    ),
    example: 'assignee:@me is:started',
    nameExample: 'In progress for me',
  },
}
