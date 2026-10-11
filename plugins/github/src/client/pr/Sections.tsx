import { Show } from 'solid-js'
import { Fold, IconButton, StatusDot } from '@gouda/ui/kit.tsx'
import { Checks } from './Checks.tsx'
import { Conversation } from './Conversation.tsx'
import { Files } from './Files.tsx'
import { Labels, Reviewers } from './People.tsx'
import { ThreadSnippet } from './Threads.tsx'
import { checksDot, checksSummary, conversationEntries, hasRenderableBody } from './model.ts'
import { HtmlBody, htmlText } from './HtmlBody.tsx'
import type { Pull } from './state.ts'

/** The folds under the overview. A section with nothing to say is left out. */
export function Sections(props: { pull: Pull; onOpen(url: string): void }) {
  const body = () => props.pull.pull()?.body ?? null
  const checks = () => props.pull.detail()?.checks ?? []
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
      <Fold title="Labels" count={props.pull.detail()?.labels.length ?? 0}>
        <Labels pull={props.pull} />
      </Fold>
      <Show when={checks().length}>
        <Fold
          title="Checks"
          count={checks().length}
          leading={<StatusDot {...checksDot(checks())} title={checksSummary(checks())} />}
        >
          <Checks pull={props.pull} onOpen={props.onOpen} />
        </Fold>
      </Show>
      <Fold title="Reviewers" count={(props.pull.detail()?.requestedReviewers.length ?? 0) + (props.pull.detail()?.requestedTeams.length ?? 0)}>
        <Reviewers pull={props.pull} />
      </Fold>
      <Fold title="Files" count={props.pull.files().length}>
        <Files pull={props.pull} />
      </Fold>
      <Fold title="Conversation" count={conversationEntries(props.pull.detail()).length}>
        <Conversation pull={props.pull} onOpen={props.onOpen} snippet={(thread) => <ThreadSnippet pull={props.pull} thread={thread} />} />
      </Fold>
    </>
  )
}
