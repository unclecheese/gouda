import { createMemo, Show, type JSX } from 'solid-js'
import type { TestFilter } from '@gouda/core/test-files.ts'
import { shownFiles } from '@gouda/plugin-changes/client/TestFiles.tsx'
import { Button, Fold, IconButton, StatusDot } from '@gouda/ui/kit.tsx'
import { Checks } from './Checks.tsx'
import { Conversation } from './Conversation.tsx'
import { createTextEdit } from './edit.ts'
import { EditedAlert } from './EditedAlert.tsx'
import { Files } from './Files.tsx'
import { Labels, Reviewers } from './People.tsx'
import { ThreadSnippet } from './Threads.tsx'
import { checksDot, checksSummary, conversationEntries, hasRenderableBody } from './model.ts'
import { HtmlBody, htmlText } from './HtmlBody.tsx'
import { createDraft, createKept } from './lazy.ts'
import { MentionTextarea } from './Mentions.tsx'
import type { Pull } from './state.ts'

/** The folds under the overview. A section with nothing to say is left out. Files leaves out tests while they're hidden. */
export function Sections(props: { pull: Pull; onOpen(url: string): void; linkedIssues?(body: () => string | null): JSX.Element; tests?: TestFilter }) {
  const checks = () => props.pull.detail()?.checks ?? []
  const files = createMemo(() => shownFiles(props.pull.files(), (file) => file.path, props.tests).shown)
  return (
    <>
      <Description pull={props.pull} onOpen={props.onOpen} />
      {props.linkedIssues?.(() => props.pull.pull()?.body ?? null)}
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
      <Fold title="Files" count={files().length}>
        <Files pull={props.pull} files={files()} />
      </Fold>
      <Fold title="Conversation" count={conversationEntries(props.pull.detail()).length}>
        <Conversation pull={props.pull} onOpen={props.onOpen} snippet={(thread) => <ThreadSnippet pull={props.pull} thread={thread} />} />
      </Fold>
    </>
  )
}

/** The description as GitHub renders it, rewritten as Markdown in a text box kept across remounts. */
function Description(props: { pull: Pull; onOpen(url: string): void }) {
  const key = `${props.pull.repo}/${props.pull.number}`
  const edit = createTextEdit(props.pull, 'body', createDraft(`pr-description:${key}`), createKept(`pr-description-base:${key}`))
  const html = () => props.pull.pull()?.bodyHtml ?? null
  const described = () => hasRenderableBody(html())
  return (
    <Fold
      title="Description"
      actions={
        <Show when={!edit.editing()}>
          <Show when={described()}>
            <IconButton icon="copy" title="Copy description" size={13} onClick={() => void navigator.clipboard?.writeText(htmlText(html()!))} />
          </Show>
          <IconButton icon="square-pen" title="Edit description" size={13} onClick={edit.start} />
        </Show>
      }
    >
      <Show
        when={edit.editing()}
        fallback={
          <Show when={described()} fallback={<Button variant="quiet" icon="plus" onClick={edit.start}>Add description</Button>}>
            <HtmlBody html={html()!} onOpen={props.onOpen} />
          </Show>
        }
      >
        <div class="pr-composer">
          <MentionTextarea
            pull={props.pull}
            class="pr-textarea pr-description-box"
            rows={8}
            aria-label="Description"
            placeholder="Describe the change in Markdown…"
            value={edit.value()}
            disabled={edit.saving()}
            onInput={(e) => edit.setValue(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && e.metaKey) {
                e.preventDefault()
                void edit.save()
              }
            }}
          />
          <div class="pr-actions">
            <Button variant="filled" disabled={edit.saving()} onClick={() => void edit.save()}>Save</Button>
            <Button variant="quiet" disabled={edit.saving()} onClick={edit.cancel}>Cancel</Button>
          </div>
          <EditedAlert edit={edit} />
        </div>
      </Show>
    </Fold>
  )
}
