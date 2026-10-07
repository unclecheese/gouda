import { createSignal, For } from 'solid-js'
import { tableLabel, type DatabaseTable } from '../contract.ts'

/** The connected database's tables, filtered by schema-qualified name, with the open one marked. */
export function TableList(props: { tables: DatabaseTable[]; selected: DatabaseTable | null; onOpen(table: DatabaseTable): void }) {
  const [filter, setFilter] = createSignal('')
  const filtered = () => {
    const query = filter().trim().toLowerCase()
    return query ? props.tables.filter((t) => `${t.schema}.${t.name}`.toLowerCase().includes(query)) : props.tables
  }
  const isSelected = (table: DatabaseTable) => props.selected?.schema === table.schema && props.selected?.name === table.name

  return (
    <>
      <input class="g-input database-filter" placeholder="Filter tables…" aria-label="Filter tables" value={filter()} onInput={(e) => setFilter(e.currentTarget.value)} />
      <div class="database-tables">
        <For each={filtered()} fallback={<p class="database-empty">No tables</p>}>
          {(table) => (
            <button
              type="button"
              class="database-table"
              title={`${table.schema}.${table.name}`}
              data-selected={isSelected(table) ? '' : undefined}
              onClick={() => props.onOpen(table)}
            >
              {tableLabel(table)}
            </button>
          )}
        </For>
      </div>
    </>
  )
}
