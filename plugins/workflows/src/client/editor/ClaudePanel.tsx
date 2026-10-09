import { createTwoFilesPatch } from 'diff'
import { createMemo, createSignal, For, Match, Show, Switch } from 'solid-js'
import { DiffLines } from '@gouda/plugin-changes/client/DiffLines.tsx'
import { diffLines } from '@gouda/plugin-changes/client/model.ts'
import { Alert, Button, Dialog, Field, Spinner } from '@gouda/ui/kit.tsx'
import { UsageLine } from '@gouda/ui/usage.tsx'
import { MAX_CLAUDE_INSTRUCTION, type WrittenByClaude } from '../../contract.ts'
import type { WorkflowEditor } from './model.ts'

const tries = (attempts: number) => (attempts === 1 ? '' : ` after ${attempts} tries`)

/** Claude's answer as a diff against the text being edited, to apply as one step or discard. */
function Proposal(props: { editor: WorkflowEditor; written: WrittenByClaude; revising: boolean; onError(error: unknown): void }) {
  const rows = createMemo(() => diffLines(createTwoFilesPatch('now', 'claude', props.editor.text(), props.written.toml)))
  const title = () => (props.revising ? 'Claude’s revision' : 'Claude’s draft')
  return (
    <div class="workflow-claude" role="region" aria-label={title()}>
      <div class="workflow-claude-head">
        <span class="workflow-claude-title">{title()}{tries(props.written.attempts)}</span>
        <UsageLine usage={props.written.usage} class="workflow-claude-usage" />
        <div class="workflow-claude-actions">
          <Button onClick={() => props.editor.claude.discard()}>Discard</Button>
          <Button variant="filled" onClick={() => void props.editor.claude.apply().catch(props.onError)}>Apply</Button>
        </div>
      </div>
      <Show when={rows().length} fallback={<p class="workflow-claude-same">It’s the same as the workflow now.</p>}>
        <div class="workflow-claude-diff" aria-label="Claude’s changes">
          <DiffLines rows={rows()} />
        </div>
      </Show>
    </div>
  )
}

/** What Claude is doing about the open workflow: waiting on it, its answer to review, or why there isn't one. */
export function ClaudePanel(props: { editor: WorkflowEditor; onError(error: unknown): void }) {
  const claude = props.editor.claude
  return (
    <Show when={claude.current()} keyed>
      {(writing) => (
        <Switch>
          <Match when={writing.state === 'asking'}>
            <div class="workflow-claude workflow-claude-asking" role="status">
              <Spinner />
              <span>{writing.revising ? 'Claude is revising the workflow…' : 'Claude is writing the workflow…'}</span>
              <Button variant="quiet" onClick={() => claude.discard()}>Cancel</Button>
            </div>
          </Match>
          <Match when={writing.state === 'failed' && writing}>
            {(failed) => (
              <div class="workflow-editor-alert">
                <Alert title="Claude couldn’t answer" actions={<Button onClick={() => claude.discard()}>Dismiss</Button>}>{failed().message}</Alert>
              </div>
            )}
          </Match>
          <Match when={writing.state === 'answered' && writing.written.problems.length > 0 && writing}>
            {(answered) => (
              <div class="workflow-editor-alert">
                <Alert
                  tone="warn"
                  title="Claude couldn’t write a valid workflow"
                  actions={
                    <>
                      <Button onClick={() => claude.discard()}>Discard</Button>
                      <Button variant="filled" onClick={() => claude.openInCode()}>Open in Code view</Button>
                    </>
                  }
                >
                  Its last attempt{tries(answered().written.attempts)} still has these problems:
                  <ul class="workflow-claude-problems" aria-label="Claude’s problems">
                    <For each={answered().written.problems}>{(problem) => <li>{problem}</li>}</For>
                  </ul>
                  <UsageLine usage={answered().written.usage} class="workflow-claude-usage" />
                </Alert>
              </div>
            )}
          </Match>
          <Match when={writing.state === 'answered' && writing}>
            {(answered) => <Proposal editor={props.editor} written={answered().written} revising={answered().revising} onError={props.onError} />}
          </Match>
        </Switch>
      )}
    </Show>
  )
}

/** "Revise with Claude…": what should change about the open workflow. */
export function ReviseDialog(props: { onRevise(instruction: string): void; onClose(): void }) {
  const [instruction, setInstruction] = createSignal('')
  const ready = () => instruction().trim() !== '' && instruction().trim().length <= MAX_CLAUDE_INSTRUCTION
  const submit = () => {
    if (!ready()) return
    props.onRevise(instruction().trim())
    props.onClose()
  }
  const focus = (el: HTMLTextAreaElement) => requestAnimationFrame(() => el.focus())

  return (
    <Dialog
      title="Revise with Claude"
      onClose={props.onClose}
      width={520}
      footer={
        <>
          <Button onClick={props.onClose}>Cancel</Button>
          <Button variant="filled" disabled={!ready()} onClick={submit}>Revise</Button>
        </>
      }
    >
      <Field label="What should change?" hint="Claude rewrites the workflow, and you see the changes before they apply.">
        <textarea
          ref={focus}
          class="g-input workflow-claude-instruction"
          aria-label="What should change?"
          rows={5}
          placeholder="Ask a person to approve before the fix step."
          value={instruction()}
          onInput={(e) => setInstruction(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key !== 'Enter' || !(e.metaKey || e.ctrlKey)) return
            e.preventDefault()
            submit()
          }}
        />
      </Field>
    </Dialog>
  )
}
