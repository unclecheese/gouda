import { Show, type JSX } from 'solid-js'
import { Spinner } from '@gouda/ui/kit.tsx'

/** A diff's header above its body, with a spinner until it loads and a note when it has no lines to show. */
export function DiffFrame(props: { head: JSX.Element; notice?: string | null; loaded: boolean; empty: boolean; children: JSX.Element }) {
  return (
    <div class="diff">
      <div class="diff-head">{props.head}</div>
      <Show when={props.notice}>{(text) => <div class="diff-notice" role="status">{text()}</div>}</Show>
      <Show when={props.loaded} fallback={<div class="changes-loading"><Spinner /></div>}>
        <Show when={!props.empty} fallback={<div class="diff-empty">No textual changes.</div>}>
          <div class="diff-body">{props.children}</div>
        </Show>
      </Show>
    </div>
  )
}
