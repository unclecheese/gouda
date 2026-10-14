import { createEffect, For, Show } from 'solid-js'
import { ConfirmButton, EmptyState, IconButton, Label, PanelResize, SegmentedControl } from '@gouda/ui/kit.tsx'
import { Markdown } from '@gouda/plugin-agents/client/markdown.tsx'
import { NOTE_SCOPE_LABEL, SCRATCHPAD_SLUG, type NoteAuthor, type NoteScope, type NoteSummary } from '../contract/notes.ts'
import type { NotesApi } from './api.ts'
import { createNotesModel, type NotesModel } from './model.ts'
import './notes.css'

const SCOPES: NoteScope[] = ['worktree', 'project', 'global']
const NEW_NOTE_LABEL: Record<NoteScope, string> = { worktree: 'New worktree note', project: 'New project note', global: 'New note for everywhere' }
const AUTHOR_LABEL: Record<NoteAuthor, string> = { user: '', agent: 'By agent', claude: 'By Claude', workflow: 'From a workflow' }

type Row = { note: NoteSummary; virtual?: boolean }

const virtualScratchpad: NoteSummary = { slug: SCRATCHPAD_SLUG, title: 'Scratchpad', author: 'user', kind: 'scratch', included: true, updatedAt: 0 }

export function NotesView(props: { api: NotesApi; worktreeId: string; projectId: string; onSaved(): void }) {
  const model = createNotesModel({ api: props.api, worktreeId: props.worktreeId, projectId: props.projectId, onSaved: () => props.onSaved() })
  const rowsOf = (scope: NoteScope): Row[] => {
    const rows = model.shown(scope).map((note) => ({ note }))
    if (scope !== 'worktree') return rows
    const scratchpad = model.scratchpad()
    const first = scratchpad ? { note: scratchpad } : { note: virtualScratchpad, virtual: true }
    return model.matches(first.note) ? [first, ...rows] : rows
  }
  const count = () => SCOPES.reduce((sum, scope) => sum + rowsOf(scope).length, 0)
  return (
    <div class="notes">
      <div class="notes-list">
        <div class="notes-head">
          <Label>Notes</Label>
          <span class="notes-count">{count()}</span>
          <input
            class="g-input notes-filter"
            type="search"
            aria-label="Filter notes"
            placeholder="Filter notes…"
            spellcheck={false}
            autocomplete="off"
            value={model.filter()}
            onInput={(e) => model.setFilter(e.currentTarget.value)}
          />
        </div>
        <div class="notes-groups">
          <For each={SCOPES}>{(scope) => <Group model={model} scope={scope} rows={rowsOf(scope)} />}</For>
        </div>
      </div>
      <PanelResize id="notes-list" label="Resize the note list" min={200} />
      <div class="notes-detail">
        <Show when={model.error()}>{(message) => <div class="notes-error" role="alert">{message()}</div>}</Show>
        <Show when={model.selected()} fallback={<EmptyState icon="notes" title="No note open" body="Pick one from the list, or press + to start one." />}>
          {(selected) => <NoteEditor model={model} scope={selected().scope} />}
        </Show>
      </div>
    </div>
  )
}

function Group(props: { model: NotesModel; scope: NoteScope; rows: Row[] }) {
  const model = props.model
  return (
    <section class="notes-group" aria-label={`${NOTE_SCOPE_LABEL[props.scope]} notes`}>
      <div class="notes-group-head">
        <Label>{NOTE_SCOPE_LABEL[props.scope]}</Label>
        <span class="notes-count">{props.rows.length}</span>
        <IconButton
          icon="plus"
          title={NEW_NOTE_LABEL[props.scope]}
          size={13}
          accent
          onClick={() => void model.createIn(props.scope)}
        />
      </div>
      <For each={props.rows}>
        {(row) => (
          <div
            class="notes-row"
            role="button"
            tabindex="0"
            classList={{ selected: model.isActive(props.scope, row.note.slug) }}
            onClick={() => (row.virtual ? model.landScratchpad() : void model.open(props.scope, row.note.slug))}
            onKeyDown={(e) => e.key === 'Enter' && e.target === e.currentTarget && e.currentTarget.click()}
          >
            <span class="notes-row-title">{row.note.title}</span>
            <Show when={AUTHOR_LABEL[row.note.author]}>{(label) => <span class="notes-row-badge">{label()}</span>}</Show>
            <span class="notes-row-actions" onClick={(e) => e.stopPropagation()}>
              <Show when={!row.virtual}>
                <ConfirmButton variant="quiet" icon="trash" title="Delete" confirmLabel="Delete note?" onConfirm={() => void model.remove(props.scope, row.note.slug)} />
              </Show>
              <IncludeBox checked={row.note.included} disabled={row.virtual} onChange={(included) => void model.toggleIncluded(props.scope, row.note.slug, included)} />
            </span>
          </div>
        )}
      </For>
    </section>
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

function NoteEditor(props: { model: NotesModel; scope: NoteScope }) {
  const model = props.model
  let editor: HTMLTextAreaElement | undefined
  createEffect(() => {
    model.body()
    if (!editor) return
    editor.style.height = 'auto'
    editor.style.height = `${editor.scrollHeight}px`
  })
  return (
    <>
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
        <span class="notes-badge">{NOTE_SCOPE_LABEL[props.scope]}</span>
        <IncludeBox
          checked={model.selectedIncluded()}
          disabled={model.selected()?.virtual}
          onChange={(included) => {
            const selected = model.selected()
            if (selected) void model.toggleIncluded(selected.scope, selected.slug, included)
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
    </>
  )
}
