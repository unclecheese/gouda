import { Prec } from '@codemirror/state'
import { keymap } from '@codemirror/view'
import { batch, createSignal, For, onCleanup, onMount, Show } from 'solid-js'
import { CodeEditor } from '@gouda/ui/code-editor/CodeEditor.tsx'
import { CodeDocument } from '@gouda/ui/code-editor/document.ts'
import { Alert, Badge, Button, EmptyState, IconButton } from '@gouda/ui/kit.tsx'
import {
  MAX_ROWS,
  tableLabel,
  type DatabaseCell,
  type DatabaseConnection,
  type DatabaseQueryResult,
  type DatabaseRows,
  type DatabaseSchemaChanged,
  type DatabaseScratch,
  type DatabaseTable,
} from '../contract.ts'
import { errorText, type DatabaseApi } from './api.ts'
import './database.css'

/** What the grid shows: a table's first rows or a query's result, and the line that sums it up. */
type Result = { columns: string[]; rows: DatabaseCell[][]; footer: string }

const count = (n: number): string => new Intl.NumberFormat().format(n)

const qid = (identifier: string): string => `"${identifier.replace(/"/g, '""')}"`

/** "SELECT · 12 rows · 34ms" for a statement that returns rows, "UPDATE · 3 affected · 5ms" for one that doesn't. */
const queryFooter = (result: DatabaseQueryResult): string => {
  const shown = result.rows.length
  const outcome = !result.columns.length
    ? `${count(result.rowCount ?? 0)} affected`
    : result.rowCount !== null && result.rowCount > shown
      ? `${count(shown)} of ${count(result.rowCount)} rows`
      : `${count(shown)} rows`
  return `${result.command || 'OK'} · ${outcome} · ${count(result.ms)}ms`
}

/**
 * A worktree's Database tool: connects on open, keeps the worktree's scratch query in a SQL editor
 * that runs on ⌘↵, lists the tables, and shows the chosen table's first rows or the query's result.
 */
export function DatabaseView(props: { api: DatabaseApi; worktreeId: string }) {
  const base = `/v1/worktrees/${props.worktreeId}/database`
  const [status, setStatus] = createSignal<'connecting' | 'connected' | 'failed'>('connecting')
  const [database, setDatabase] = createSignal('')
  const [error, setError] = createSignal<string | null>(null)
  const [tables, setTables] = createSignal<DatabaseTable[]>([])
  const [filter, setFilter] = createSignal('')
  const [selected, setSelected] = createSignal<DatabaseTable | null>(null)
  const [result, setResult] = createSignal<Result | null>(null)
  const [scratch, setScratch] = createSignal<CodeDocument | null>(null)
  const [scratchError, setScratchError] = createSignal<string | null>(null)
  const [running, setRunning] = createSignal(false)

  let connection = 0
  let selection = 0
  const loadTables = async () => {
    const mine = connection
    const list = await props.api.get<DatabaseTable[]>(`${base}/tables`)
    if (mine === connection) setTables(list)
  }

  const connect = async () => {
    const mine = ++connection
    selection++
    batch(() => {
      setStatus('connecting')
      setError(null)
      setTables([])
      setSelected(null)
      setResult(null)
    })
    try {
      const result = await props.api.post<DatabaseConnection>(`${base}/connect`)
      if (mine !== connection) return
      batch(() => {
        setDatabase(result.database)
        setStatus('connected')
      })
      await loadTables()
    } catch (e) {
      if (mine !== connection) return
      setError(errorText(e))
      if (status() === 'connecting') setStatus('failed')
    }
  }

  const loadScratch = async () => {
    try {
      const { sql } = await props.api.get<DatabaseScratch>(`${base}/scratch`)
      setScratch(new CodeDocument('scratch', { text: sql, path: 'scratch.sql', save: (text) => props.api.put(`${base}/scratch`, { sql: text }) }))
    } catch (e) {
      setScratchError(errorText(e))
    }
  }

  const openTable = async (table: DatabaseTable) => {
    const mine = ++selection
    const editor = scratch()
    const expectedText = editor?.text()
    batch(() => {
      setSelected(table)
      setError(null)
    })
    try {
      const page = await props.api.get<DatabaseRows>(`${base}/rows?${new URLSearchParams({ schema: table.schema, name: table.name })}`)
      if (mine !== selection) return
      setResult({ columns: page.columns, rows: page.rows, footer: `${count(page.rows.length)} of ${count(page.total)} rows` })
      editor?.replace(`SELECT * FROM ${qid(table.schema)}.${qid(table.name)} LIMIT ${MAX_ROWS};`, { expectedText })
    } catch (e) {
      if (mine === selection) setError(errorText(e))
    }
  }

  const run = async () => {
    const editor = scratch()
    const sql = editor?.text().trim()
    if (!editor || !sql || running() || status() !== 'connected') return
    const mine = ++selection
    setRunning(true)
    try {
      await editor.flush().catch(() => {})
      const outcome = await props.api.post<DatabaseQueryResult>(`${base}/query`, { sql })
      if (mine !== selection) return
      batch(() => {
        setResult({ columns: outcome.columns, rows: outcome.rows, footer: queryFooter(outcome) })
        setSelected(null)
        setError(null)
      })
    } catch (e) {
      if (mine === selection) setError(errorText(e))
    } finally {
      setRunning(false)
    }
  }
  const runKeys = Prec.highest(keymap.of([{ key: 'Mod-Enter', preventDefault: true, run: () => (void run(), true) }]))

  onMount(() => {
    void connect()
    void loadScratch()
  })
  onCleanup(props.api.on('database:schema-changed', (payload: DatabaseSchemaChanged) => {
    if (payload.worktreeId === props.worktreeId && status() === 'connected') void loadTables().catch((e: unknown) => setError(errorText(e)))
  }))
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
        <Button variant="filled" icon="play" title="Run query ⌘↵" disabled={!scratch() || running() || status() !== 'connected'} onClick={() => void run()}>
          Run
        </Button>
        <IconButton icon="refresh" title="Reconnect" onClick={() => void connect()} />
      </div>
      <div class="database-console">
        <Show when={scratch()} fallback={<Show when={scratchError()}>{(message) => <div class="database-alert"><Alert>{message()}</Alert></div>}</Show>}>
          {(editor) => (
            <>
              <CodeEditor document={editor()} label="SQL query" extensions={runKeys} />
              <Show when={editor().error()}>{(message) => <div class="database-console-error" role="alert">{`Couldn't save the query: ${message()}`}</div>}</Show>
            </>
          )}
        </Show>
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
          <Show when={result()} fallback={<Show when={!error()}><EmptyState icon="database" title="Choose a table, or run a query" /></Show>}>
            {(shown) => (
              <>
                <div class="database-footer">{shown().footer}</div>
                <div class="database-grid-wrap">
                  <table class="database-grid">
                    <thead>
                      <tr><For each={shown().columns}>{(column) => <th>{column}</th>}</For></tr>
                    </thead>
                    <tbody>
                      <For each={shown().rows}>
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
