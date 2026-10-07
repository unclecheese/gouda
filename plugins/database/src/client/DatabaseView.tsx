import { batch, createSignal, For, onCleanup, onMount, Show } from 'solid-js'
import { Alert, Badge, Button, EmptyState, IconButton } from '@gouda/ui/kit.tsx'
import { tableLabel, type DatabaseCell, type DatabaseColumn, type DatabaseConnection, type DatabaseKey, type DatabaseRows, type DatabaseTable } from '../contract.ts'
import { errorText, type DatabaseApi } from './api.ts'
import { RowDetail } from './RowDetail.tsx'
import './database.css'

const count = (n: number): string => new Intl.NumberFormat().format(n)

/** A worktree's Database tool: connects on open, lists the tables, and shows the chosen table's first rows to edit. */
export function DatabaseView(props: { api: DatabaseApi; worktreeId: string }) {
  const base = `/v1/worktrees/${props.worktreeId}/database`
  const [status, setStatus] = createSignal<'connecting' | 'connected' | 'failed'>('connecting')
  const [database, setDatabase] = createSignal('')
  const [error, setError] = createSignal<string | null>(null)
  const [tables, setTables] = createSignal<DatabaseTable[]>([])
  const [filter, setFilter] = createSignal('')
  const [selected, setSelected] = createSignal<DatabaseTable | null>(null)
  const [rows, setRows] = createSignal<DatabaseRows | null>(null)
  /** The table the grid's rows belong to, and its columns. Null for a query's results, which can't be edited. */
  const [source, setSource] = createSignal<{ table: DatabaseTable; columns: DatabaseColumn[] } | null>(null)
  const [active, setActive] = createSignal<number | null>(null)
  const [inserting, setInserting] = createSignal(false)
  const [busy, setBusy] = createSignal(false)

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
      setSource(null)
      setActive(null)
      setInserting(false)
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

  const query = (table: DatabaseTable) => new URLSearchParams({ schema: table.schema, name: table.name })

  const openTable = async (table: DatabaseTable) => {
    const mine = ++selection
    batch(() => {
      setSelected(table)
      setError(null)
      setActive(null)
      setInserting(false)
    })
    try {
      const [page, columns] = await Promise.all([
        props.api.get<DatabaseRows>(`${base}/rows?${query(table)}`),
        props.api.get<DatabaseColumn[]>(`${base}/columns?${query(table)}`),
      ])
      if (mine !== selection) return
      batch(() => {
        setRows(page)
        setSource({ table, columns })
      })
    } catch (e) {
      if (mine === selection) setError(errorText(e))
    }
  }

  const keyOf = (row: DatabaseCell[]): DatabaseKey => {
    const page = rows()!
    return Object.fromEntries(source()!.columns.filter((c) => c.primaryKey).map((c) => [c.name, row[page.columns.indexOf(c.name)] ?? '']))
  }
  const sameKey = (a: DatabaseKey, b: DatabaseKey) => Object.keys(a).every((name) => a[name] === b[name])

  /** Runs a row edit, then reloads the table's rows and reopens the row whose key `work` returns, if it's still there. */
  const write = async (work: (table: DatabaseTable) => Promise<DatabaseKey | null>) => {
    const from = source()
    if (!from) return
    const mine = selection
    setBusy(true)
    try {
      const reopen = await work(from.table)
      const page = await props.api.get<DatabaseRows>(`${base}/rows?${query(from.table)}`)
      if (mine !== selection) return
      batch(() => {
        setError(null)
        setInserting(false)
        setRows(page)
        const index = reopen ? page.rows.findIndex((row) => sameKey(keyOf(row), reopen)) : -1
        setActive(index < 0 ? null : index)
      })
    } catch (e) {
      if (mine === selection) setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  const save = (row: DatabaseCell[], edits: Array<[string, DatabaseCell]>) =>
    write(async (table) => {
      const key = keyOf(row)
      for (const [column, value] of edits) {
        await props.api.post(`${base}/update`, { ...table, column, value, key: { ...key } })
        if (column in key) key[column] = value ?? ''
      }
      return key
    })
  const insert = (values: Record<string, DatabaseCell>) =>
    write(async (table) => {
      await props.api.post(`${base}/insert`, { ...table, values })
      return null
    })
  const remove = (row: DatabaseCell[]) =>
    write(async (table) => {
      await props.api.post(`${base}/delete`, { ...table, key: keyOf(row) })
      return null
    })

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
  const hasKey = () => !!source()?.columns.some((c) => c.primaryKey)
  const activeRow = () => {
    const index = active()
    return index === null ? undefined : rows()?.rows[index]
  }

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
                <div class="database-footer">
                  <span>{`${count(page().rows.length)} of ${count(page().total)} rows`}</span>
                  <span class="spacer" />
                  <Show when={hasKey()}>
                    <Button variant="quiet" icon="plus" disabled={busy()} onClick={() => batch(() => { setActive(null); setInserting(true) })}>Add row</Button>
                  </Show>
                </div>
                <div class="database-result">
                  <div class="database-grid-wrap">
                    <table class="database-grid">
                      <thead>
                        <tr><For each={page().columns}>{(column) => <th>{column}</th>}</For></tr>
                      </thead>
                      <tbody>
                        <For each={page().rows}>
                          {(row, index) => (
                            <tr data-selected={active() === index() ? '' : undefined} onClick={() => batch(() => { setInserting(false); setActive(index()) })}>
                              <For each={row}>{(value) => <td data-null={value === null ? '' : undefined} title={value ?? undefined}>{value ?? 'NULL'}</td>}</For>
                            </tr>
                          )}
                        </For>
                      </tbody>
                    </table>
                  </div>
                  <Show when={inserting() && source()}>
                    {(from) => (
                      <RowDetail insert table={from().table} columns={page().columns} meta={from().columns} row={[]} busy={busy()} onClose={() => setInserting(false)} onInsert={(values) => void insert(values)} />
                    )}
                  </Show>
                  <Show when={!inserting() && activeRow()} keyed>
                    {(row) => (
                      <RowDetail
                        table={source()?.table ?? null}
                        columns={page().columns}
                        meta={source()?.columns ?? []}
                        row={row}
                        busy={busy()}
                        onClose={() => setActive(null)}
                        onSave={(edits) => void save(row, edits)}
                        onDelete={() => void remove(row)}
                      />
                    )}
                  </Show>
                </div>
              </>
            )}
          </Show>
        </div>
      </div>
    </div>
  )
}
