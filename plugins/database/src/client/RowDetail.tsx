import { createSignal, For, Show } from 'solid-js'
import { Button, ConfirmButton, Field, IconButton, PanelResize } from '@gouda/ui/kit.tsx'
import type { DatabaseCell, DatabaseColumn, DatabaseTable } from '../contract.ts'

type Draft = Record<string, { value: string; isNull: boolean }>

/**
 * One row's columns as fields. Editable when the rows are a table's and the table has a primary key;
 * otherwise it says why not. A new row starts with every column NULL, so untouched columns take their default.
 */
export function RowDetail(props: {
  insert?: boolean
  /** The table the row belongs to, or null for a query's results. */
  table: DatabaseTable | null
  columns: string[]
  meta: DatabaseColumn[]
  row: DatabaseCell[]
  busy: boolean
  onClose(): void
  onSave?(edits: Array<[string, DatabaseCell]>): void
  onInsert?(values: Record<string, DatabaseCell>): void
  onDelete?(): void
}) {
  const metaOf = (name: string) => props.meta.find((column) => column.name === name)
  const editable = () => !!props.table && props.meta.some((column) => column.primaryKey)
  const [draft, setDraft] = createSignal<Draft>(
    Object.fromEntries(props.columns.map((name, i) => [name, props.insert ? { value: '', isNull: true } : { value: props.row[i] ?? '', isNull: props.row[i] === null }])),
  )
  const set = (name: string, patch: Partial<Draft[string]>) => setDraft((d) => ({ ...d, [name]: { ...d[name]!, ...patch } }))
  const valueOf = (name: string): DatabaseCell => (draft()[name]!.isNull ? null : draft()[name]!.value)

  const save = () => {
    if (props.insert) {
      props.onInsert?.(Object.fromEntries(props.columns.filter((name) => !draft()[name]!.isNull).map((name) => [name, valueOf(name)])))
      return
    }
    const edits = props.columns.flatMap((name, i): Array<[string, DatabaseCell]> => (valueOf(name) === props.row[i] ? [] : [[name, valueOf(name)]]))
    if (edits.length) props.onSave?.(edits)
  }

  const heading = () => (props.insert ? `New row in ${props.table?.name}` : props.table ? `Row in ${props.table.name}` : 'Row')
  const hint = (name: string) => [metaOf(name)?.dataType, metaOf(name)?.primaryKey ? 'Primary key' : ''].filter(Boolean).join(' · ')

  return (
    <>
      <PanelResize id="database-row" label="Resize the row" panel="after" min={240} />
      <aside class="database-row" aria-label={heading()}>
        <div class="database-row-header">
          <span class="database-heading">{heading()}</span>
          <span class="spacer" />
          <IconButton icon="x" title="Close row" size={13} onClick={() => props.onClose()} />
        </div>
        <div class="database-row-fields">
          <For each={props.columns}>
            {(name) => (
              <div class="database-row-field">
                <Field label={name} hint={hint(name)}>
                  <textarea
                    class="g-input database-row-value"
                    rows={1}
                    spellcheck={false}
                    disabled={!editable() || draft()[name]!.isNull}
                    value={draft()[name]!.isNull ? '' : draft()[name]!.value}
                    placeholder={draft()[name]!.isNull ? 'NULL' : ''}
                    onInput={(e) => set(name, { value: e.currentTarget.value })}
                  />
                </Field>
                <Show when={editable() && (props.insert || (metaOf(name)?.nullable ?? true))}>
                  <label class="g-check">
                    <input type="checkbox" checked={draft()[name]!.isNull} onChange={(e) => set(name, { isNull: e.currentTarget.checked })} />
                    Set to NULL
                  </label>
                </Show>
              </div>
            )}
          </For>
        </div>
        <div class="database-row-actions">
          <Show
            when={editable()}
            fallback={
              <p class="database-row-note">
                {props.table ? "This table has no primary key, so its rows can't be edited here." : 'To edit a row, open its table from the list.'}
              </p>
            }
          >
            <Button variant="filled" disabled={props.busy} onClick={save}>Save</Button>
            <Show when={!props.insert}>
              <ConfirmButton variant="quiet" disabled={props.busy} confirmLabel="Delete row?" onConfirm={() => props.onDelete?.()}>Delete</ConfirmButton>
            </Show>
          </Show>
        </div>
      </aside>
    </>
  )
}
