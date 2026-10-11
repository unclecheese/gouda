import { Show } from 'solid-js'
import type { FileStatus } from '../contract/changes.ts'
import { splitPath, statusLetter } from './model.ts'

/** A file row's status letter, name and folder, and its added and removed line counts when `stat` is set. */
export function FileSummary(props: { path: string; status: FileStatus; additions?: number; deletions?: number; stat: boolean }) {
  const parts = () => splitPath(props.path)
  return (
    <>
      <span class="changes-status" data-status={props.status}>{statusLetter(props.status)}</span>
      <span class="changes-path">
        <span class="changes-name">{parts().name}</span>
        <span class="changes-dir">{parts().dir}</span>
      </span>
      <Show when={props.stat}>
        <span class="changes-stat">
          <Show when={props.additions}><span class="add">+{props.additions}</span></Show>
          <Show when={props.deletions}><span class="del">−{props.deletions}</span></Show>
        </span>
      </Show>
    </>
  )
}
