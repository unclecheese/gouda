import { batch, createSignal, For, onCleanup, onMount, Show } from 'solid-js'
import { Alert, Badge, EmptyState, IconButton } from '@gouda/ui/kit.tsx'
import { tableLabel, type DatabaseConnection, type DatabaseRows, type DatabaseTable } from '../contract.ts'
import { errorText, type DatabaseApi } from './api.ts'
import './database.css'

const count = (n: number): string => new Intl.NumberFormat().format(n)

/** A worktree's Database tool: connects on open, lists the tables, and shows the chosen table's first rows. */
export function DatabaseView(props: { api: DatabaseApi; worktreeId: string }) {
  const base = `/v1/worktrees/${props.worktreeId}/database`
  const [status, setStatus] = createSignal<'connecting' | 'connected' | 'failed'>('connecting')
  const [database, setDatabase] = createSignal('')
  const [error, setError] = createSignal<string | null>(null)
  const [tables, setTables] = createSignal<DatabaseTable[]>([])
  const [filter, setFilter] = createSignal('')
  const [selected, setSelected] = createSignal<DatabaseTable | null>(null)
  const [rows, setRows] = createSignal<DatabaseRows | null>(null)

  let connection = 0
  let selection = 0
  const connect = async () => {
    const mine = ++connection
    selection++
    batch(() => {
      setStatus('connecting')
      setError(null)
      setTables([])
      setSelected(null)
      setRows(null)
    })
    try {
      const result = await props.api.post<DatabaseConnection>(`${base}/connect`)
      if (mine !== connection) return
      batch(() => {
        setDatabase(result.database)
        setStatus('connected')
      })
      const list = await props.api.get<DatabaseTable[]>(`${base}/tables`)
      if (mine === connection) setTables(list)
    } catch (e) {
      if (mine !== connection) return
      setError(errorText(e))
      if (status() === 'connecting') setStatus('failed')
    }
  }

  const openTable = async (table: DatabaseTable) => {
    const mine = ++selection
    batch(() => {
      setSelected(table)
      setError(null)
    })
    try {
      const page = await props.api.get<DatabaseRows>(`${base}/rows?${new URLSearchParams({ schema: table.schema, name: table.name })}`)
      if (mine === selection) setRows(page)
    } catch (e) {
      if (mine === selection) setError(errorText(e))
    }
  }

  onMount(() => void connect())
  onCleanup(() => {
    connection++
    selection++
    void props.api.post(`${base}/disconnect`).catch(() => {})
  })

  const filtered = () => {
    const query = filter().trim().toLowerCase()
    return query ? tables().filter((t) => `${t.schema}.${t.name}`.toLowerCase().includes(query)) : tables()
  }
  const isSelected = (table: DatabaseTable) => selected()?.schema === table.schema && selected()?.name === table.name

  return (
    <div class="database">
      <div class="database-toolbar">
        <span class="database-heading">Database</span>
        <Badge tone={status() === 'connected' ? 'ok' : status() === 'failed' ? 'danger' : 'neutral'}>
          {status() === 'connected' ? database() : status() === 'connecting' ? 'Connecting…' : 'Not connected'}
        </Badge>
        <span class="spacer" />
        <IconButton icon="refresh" title="Reconnect" onClick={() => void connect()} />
      </div>
      <div class="database-body">
        <div class="database-list">
          <Show when={status() === 'connected'}>
            <input class="g-input database-filter" placeholder="Filter tables…" aria-label="Filter tables" value={filter()} onInput={(e) => setFilter(e.currentTarget.value)} />
            <div class="database-tables">
              <For each={filtered()} fallback={<p class="database-empty">No tables</p>}>
                {(table) => (
                  <button
                    type="button"
                    class="database-table"
                    title={`${table.schema}.${table.name}`}
                    data-selected={isSelected(table) ? '' : undefined}
                    onClick={() => void openTable(table)}
                  >
                    {tableLabel(table)}
                  </button>
                )}
              </For>
            </div>
          </Show>
        </div>
        <div class="database-detail">
          <Show when={error()}>{(message) => <div class="database-alert"><Alert>{message()}</Alert></div>}</Show>
          <Show when={rows()} fallback={<Show when={!error()}><EmptyState icon="database" title="Choose a table" /></Show>}>
            {(page) => (
              <>
                <div class="database-footer">{`${count(page().rows.length)} of ${count(page().total)} rows`}</div>
                <div class="database-grid-wrap">
                  <table class="database-grid">
                    <thead>
                      <tr><For each={page().columns}>{(column) => <th>{column}</th>}</For></tr>
                    </thead>
                    <tbody>
                      <For each={page().rows}>
                        {(row) => (
                          <tr>
                            <For each={row}>{(value) => <td data-null={value === null ? '' : undefined} title={value ?? undefined}>{value ?? 'NULL'}</td>}</For>
                          </tr>
                        )}
                      </For>
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </Show>
        </div>
      </div>
    </div>
  )
}
