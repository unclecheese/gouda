import { Show } from 'solid-js'
import { relativeAge } from '@gouda/ui/age.ts'
import { Badge } from '@gouda/ui/kit.tsx'
import type { SourceItem } from '@gouda/plugin-sources/contract.ts'
import type { SourceView } from '@gouda/plugin-sources/client/view.ts'
import type { RollbarItemSummary } from '../contract.ts'
import { capitalised, levelTone } from './details.ts'
import { RollbarDetail, RollbarStatus } from './ErrorDetail.tsx'
import './rollbar.css'

const occurrences = (count: number) => `${count.toLocaleString()} occurrence${count === 1 ? '' : 's'}`

/** A Rollbar error in a list: its level, title, counter, environment, how often it happened and when it last did. */
export function RollbarRow(props: { item: SourceItem; workspace: string | null }) {
  const error = () => props.item.summary as RollbarItemSummary
  return (
    <span class="rb-row">
      <span class="rb-row-line">
        <Show when={error().level}>{(level) => <Badge tone={levelTone(level())}>{capitalised(level())}</Badge>}</Show>
        <span class="rb-title">{error().title}</span>
      </span>
      <span class="rb-meta">
        <span class="rb-counter">{props.item.identifier}</span>
        <Show when={props.workspace}>{(name) => <span class="rb-workspace">{name()}</span>}</Show>
        <Show when={error().environment}>{(environment) => <span>{environment()}</span>}</Show>
        <Show when={error().totalOccurrences != null}><span>{occurrences(error().totalOccurrences!)}</span></Show>
        <Show when={error().lastOccurrenceAt != null}><span>{relativeAge(error().lastOccurrenceAt)}</span></Show>
      </span>
    </span>
  )
}

export const rollbarView: SourceView = {
  provider: 'rollbar',
  label: 'Rollbar',
  empty: 'No active errors in the linked Rollbar projects.',
  searchPlaceholder: 'Search by title, or #142',
  startsClaude: false,
  Row: RollbarRow,
  Status: RollbarStatus,
  Detail: RollbarDetail,
}
