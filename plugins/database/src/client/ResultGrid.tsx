import { For } from 'solid-js'
import type { DatabaseCell } from '../contract.ts'

/** Rows as a table, with NULL shown apart from the text "NULL" and the active row marked. */
export function ResultGrid(props: { columns: string[]; rows: DatabaseCell[][]; active: number | null; onSelect(index: number): void }) {
  return (
    <div class="database-grid-wrap">
      <table class="database-grid">
        <thead>
          <tr><For each={props.columns}>{(column) => <th>{column}</th>}</For></tr>
        </thead>
        <tbody>
          <For each={props.rows}>
            {(row, index) => (
              <tr data-selected={props.active === index() ? '' : undefined} onClick={() => props.onSelect(index())}>
                <For each={row}>{(value) => <td data-null={value === null ? '' : undefined} title={value ?? undefined}>{value ?? 'NULL'}</td>}</For>
              </tr>
            )}
          </For>
        </tbody>
      </table>
    </div>
  )
}
