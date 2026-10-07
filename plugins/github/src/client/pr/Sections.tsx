import { Show } from 'solid-js'
import { Fold, IconButton } from '@gouda/ui/kit.tsx'
import { hasRenderableBody } from './model.ts'
import { HtmlBody, htmlText } from './HtmlBody.tsx'
import type { Pull } from './state.ts'

/** The folds under the overview, in acorn's order. A section with nothing to say is left out. */
export function Sections(props: { pull: Pull; onOpen(url: string): void }) {
  const body = () => props.pull.pull()?.body ?? null
  return (
    <>
      <Show when={hasRenderableBody(body())}>
        <Fold
          title="Description"
          actions={<IconButton icon="copy" title="Copy description" size={13} onClick={() => void navigator.clipboard?.writeText(htmlText(body()!))} />}
        >
          <HtmlBody html={body()!} onOpen={props.onOpen} />
        </Fold>
      </Show>
    </>
  )
}
