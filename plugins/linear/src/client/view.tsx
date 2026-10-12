import { Show } from 'solid-js'
import { relativeAge } from '@gouda/ui/age.ts'
import { Icon, type IconName } from '@gouda/ui/kit.tsx'
import type { SourceItem } from '@gouda/plugin-sources/contract.ts'
import type { SourceView } from '@gouda/plugin-sources/client/view.ts'
import type { LinearIssueSummary, LinearStateType } from '../contract.ts'
import './linear.css'

const STATE_ICONS: Record<LinearStateType, IconName> = {
  triage: 'circle-help',
  backlog: 'circle-dashed',
  unstarted: 'circle',
  started: 'circle-dot',
  completed: 'circle-check',
  canceled: 'circle-x',
}

export const stateIcon = (type: string): IconName => STATE_ICONS[type as LinearStateType] ?? 'circle'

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

export const linearView: SourceView = {
  provider: 'linear',
  label: 'Linear',
  empty: 'No open issues in the linked Linear projects.',
  searchPlaceholder: 'Search by title, or ENG-42 or #42',
  Row: LinearRow,
}
