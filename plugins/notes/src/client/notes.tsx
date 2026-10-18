import { createEffect, For, Show } from 'solid-js'
import { ConfirmButton, EmptyState, IconButton, SegmentedControl } from '@gouda/ui/kit.tsx'
import { Markdown } from '@gouda/plugin-agents/client/markdown.tsx'
import { SCRATCHPAD_SLUG, type NoteAuthor, type NoteSummary } from '../contract/notes.ts'
import type { NotesModel } from './model.ts'
import './notes.css'

const AUTHOR_LABEL: Record<NoteAuthor, string> = { user: '', agent: 'By agent', claude: 'By Claude', workflow: 'From a workflow' }

type Row = { note: NoteSummary; virtual?: boolean }

const virtualScratchpad: NoteSummary = { slug: SCRATCHPAD_SLUG, title: 'Scratchpad', author: 'user', kind: 'scratch', included: true, updatedAt: 0 }

export function NewNoteButton(props: { model: NotesModel }) {
  return <IconButton icon="plus" title="New note" size={13} accent onClick={() => void props.model.create()} />
}

/** The worktree's notes, its scratchpad first. `active` is false while the editor isn't on show, so no row looks picked. */
export function NoteList(props: { model: NotesModel; active: boolean; onPick(): void }) {
  const model = props.model
  const rows = (): Row[] => {
    const scratchpad = model.scratchpad()
    return [scratchpad ? { note: scratchpad } : { note: virtualScratchpad, virtual: true }, ...model.shown().map((note) => ({ note }))]
  }
  const pick = (row: Row) => {
    props.onPick()
    if (row.virtual) model.landScratchpad()
    else void model.open(row.note.slug)
  }
  return (
    <div class="notes-rows" role="list" aria-label="Notes">
      <For each={rows()}>
        {(row) => (
          <div
            class="notes-row"
            role="button"
            tabindex="0"
            classList={{ selected: props.active && model.isActive(row.note.slug) }}
            onClick={() => pick(row)}
            onKeyDown={(e) => e.key === 'Enter' && e.target === e.currentTarget && e.currentTarget.click()}
          >
            <span class="notes-row-title">{row.note.title}</span>
            <Show when={AUTHOR_LABEL[row.note.author]}>{(label) => <span class="notes-row-badge">{label()}</span>}</Show>
            <span class="notes-row-actions" onClick={(e) => e.stopPropagation()}>
              <Show when={!row.virtual}>
                <ConfirmButton variant="quiet" icon="trash" title="Delete" confirmLabel="Delete note?" onConfirm={() => void model.remove(row.note.slug)} />
              </Show>
              <IncludeBox checked={row.note.included} disabled={row.virtual} onChange={(included) => void model.toggleIncluded(row.note.slug, included)} />
            </span>
          </div>
        )}
      </For>
    </div>
  )
}

function IncludeBox(props: { checked: boolean; disabled?: boolean; onChange(included: boolean): void }) {
  return (
    <input
      type="checkbox"
      class="notes-include"
      aria-label="Include in Claude's context"
      title="Include in Claude's context"
      checked={props.checked}
      disabled={props.disabled}
      onChange={(e) => props.onChange(e.currentTarget.checked)}
    />
  )
}

export function NoteEditor(props: { model: NotesModel }) {
  const model = props.model
  let editor: HTMLTextAreaElement | undefined
  createEffect(() => {
    model.body()
    if (!editor) return
    editor.style.height = 'auto'
    editor.style.height = `${editor.scrollHeight}px`
  })
  return (
    <div class="notes-detail">
      <Show when={model.error()}>{(message) => <div class="notes-error" role="alert">{message()}</div>}</Show>
      <Show when={model.selected()} fallback={<EmptyState icon="notes" title="No note open" body="Pick one from the list, or press + to start one." />}>
        <div class="notes-toolbar" role="toolbar" aria-label="Note actions">
          <input
            ref={model.titleRef}
            class="notes-title"
            aria-label="Note title"
            placeholder="Untitled"
            spellcheck={false}
            value={model.title()}
            onInput={(e) => model.onTitleInput(e.currentTarget.value)}
            onBlur={() => model.flush()}
          />
          <IncludeBox
            checked={model.selectedIncluded()}
            disabled={model.selected()?.virtual}
            onChange={(included) => {
              const selected = model.selected()
              if (selected) void model.toggleIncluded(selected.slug, included)
            }}
          />
          <div class="notes-view">
            <SegmentedControl
              options={[{ value: 'edit', label: 'Edit' }, { value: 'preview', label: 'Preview' }]}
              value={model.preview() ? 'preview' : 'edit'}
              onChange={(value) => model.switchView(value)}
            />
          </div>
          <span class="notes-saving">{model.saving() ? 'Saving…' : ''}</span>
        </div>
        <div class="notes-body">
          <Show when={!model.preview()} fallback={<Markdown class="notes-preview" text={model.body()} />}>
            <textarea
              ref={editor}
              class="notes-editor"
              aria-label="Note body"
              spellcheck={false}
              value={model.body()}
              onInput={(e) => model.onBodyInput(e.currentTarget.value)}
              onBlur={() => model.flush()}
            />
          </Show>
        </div>
      </Show>
    </div>
  )
}
