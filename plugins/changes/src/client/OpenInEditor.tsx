import { Show } from 'solid-js'
import { IconButton } from '@gouda/ui/kit.tsx'
import { firstChangedLine, type DiffRow } from './model.ts'

/**
 * Opens a diff's file in the Editor at `line`. `from` is the revision the diff numbers its new side
 * in, a commit sha or `index`; without it, the numbers are the file on disk's.
 */
export type OpenInEditor = (path: string, line?: number, from?: string) => void

/** A diff header's Open in editor button, which opens the file at its first change. A deleted file can't be opened. */
export function OpenInEditorButton(props: { rows: DiffRow[]; deleted: boolean; onOpen?(line?: number): void }) {
  return (
    <Show when={props.onOpen}>
      {(open) => <IconButton icon="editor" title="Open in editor" size={13} disabled={props.deleted} onClick={() => open()(firstChangedLine(props.rows))} />}
    </Show>
  )
}
