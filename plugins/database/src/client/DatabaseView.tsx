import { Prec } from '@codemirror/state'
import { keymap } from '@codemirror/view'
import { batch, createEffect, createSignal, on, onCleanup, onMount, Show } from 'solid-js'
import { CodeEditor } from '@gouda/ui/code-editor/CodeEditor.tsx'
import { CodeDocument } from '@gouda/ui/code-editor/document.ts'
import { Alert, Button, EmptyState, PanelResize } from '@gouda/ui/kit.tsx'
import { messageOf } from '@gouda/ui/errors.ts'
import {
  MAX_ROWS,
  type DatabaseCell,
  type DatabaseColumn,
  type DatabaseCompletions,
  type DatabaseConnection,
  type DatabaseDelete,
  type DatabaseGenerate,
  type DatabaseGenerated,
  type DatabaseInsert,
  type DatabaseKey,
  type DatabaseQueryResult,
  type DatabaseRows,
  type DatabaseSavedQueriesChanged,
  type DatabaseSavedQuery,
  type DatabaseSaveQuery,
  type DatabaseSchemaChanged,
  type DatabaseScratch,
  type DatabaseTable,
  type DatabaseUpdate,
} from '../contract.ts'
import { relation } from '../sql.ts'
import type { DatabaseApi } from './api.ts'
import { sqlCompletions } from './completions.ts'
import { DatabaseToolbar, type ConnectionStatus } from './DatabaseToolbar.tsx'
import { GenerateSqlDialog } from './GenerateSqlDialog.tsx'
import { connectFailure, NotConnected, type ConnectFailure } from './NotConnected.tsx'
import { ResultGrid } from './ResultGrid.tsx'
import { RowDetail } from './RowDetail.tsx'
import { SaveQueryDialog } from './SaveQueryDialog.tsx'
import { TableList } from './TableList.tsx'
import './database.css'

/** What the grid shows: a table's first rows or a query's result, and the line that sums it up. */
type Result = { columns: string[]; rows: DatabaseCell[][]; footer: string }

const count = (n: number): string => new Intl.NumberFormat().format(n)

const tableResult = (page: DatabaseRows): Result => ({ columns: page.columns, rows: page.rows, footer: `${count(page.rows.length)} of ${count(page.total)} rows` })

/**
 * "SELECT · 12 rows · 34ms" for a statement that returns rows, "UPDATE · 3 affected · 5ms" for one that doesn't,
 * and "First 500 rows · 34ms" for one that returned more than the tool reads.
 */
const queryResult = (result: DatabaseQueryResult): Result => {
  const shown = result.rows.length
  const ms = `${count(result.ms)}ms`
  if (result.truncated && result.rowCount === null) return { columns: result.columns, rows: result.rows, footer: `First ${count(shown)} rows · ${ms}` }
  const outcome = !result.columns.length
    ? `${count(result.rowCount ?? 0)} affected`
    : result.rowCount !== null && result.rowCount > shown
      ? `${count(shown)} of ${count(result.rowCount)} rows`
      : `${count(shown)} rows`
  return { columns: result.columns, rows: result.rows, footer: `${result.command || 'OK'} · ${outcome} · ${ms}` }
}

/** The worktree's Docker containers, where the app has them: how many run and how many are stopped, and a way to start the stopped ones. */
export type DatabaseContainers = { readonly running: number; readonly stopped: number; start(): Promise<void> }

// Containers take a moment to accept connections once they start, so an unreachable database is tried a few more times.
const START_ATTEMPTS = 5
const START_RETRY_MS = 1000

/**
 * A worktree's Database tool: connects on open, keeps the worktree's scratch query in a SQL editor
 * that runs on ⌘↵, lists the tables, and shows the chosen table's first rows to edit or the query's result.
 * The project's saved queries load into the editor from a picker, and Save adds the editor's query to them.
 * Generate has Claude write the editor's query from a description.
 *
 * While it can't connect it says why instead, offers the next steps, and tries again on window focus and when the
 * worktree's containers start.
 */
export function DatabaseView(props: {
  api: DatabaseApi
  worktreeId: string
  projectId: string
  containers?: DatabaseContainers
  /** Opens Project settings at the Database section. */
  onOpenSettings?(): void
  /** Puts `text` in the worktree's message to Claude, without sending it. */
  onAskClaude?(text: string): void
}) {
  const base = `/v1/worktrees/${props.worktreeId}/database`
  const [status, setStatus] = createSignal<ConnectionStatus>('connecting')
  const [database, setDatabase] = createSignal('')
  const [error, setError] = createSignal<string | null>(null)
  /** Why the last connect failed, kept while trying again so the screen doesn't flicker. */
  const [failure, setFailure] = createSignal<ConnectFailure | null>(null)
  const [starting, setStarting] = createSignal(false)
  const [startError, setStartError] = createSignal<string | null>(null)
  const [tables, setTables] = createSignal<DatabaseTable[]>([])
  const [selected, setSelected] = createSignal<DatabaseTable | null>(null)
  const [result, setResult] = createSignal<Result | null>(null)
  /** The table the grid's rows belong to, and its columns. Null for a query's results, which can't be edited. */
  const [source, setSource] = createSignal<{ table: DatabaseTable; columns: DatabaseColumn[] } | null>(null)
  const [active, setActive] = createSignal<number | null>(null)
  const [inserting, setInserting] = createSignal(false)
  const [busy, setBusy] = createSignal(false)
  const [scratch, setScratch] = createSignal<CodeDocument | null>(null)
  const [scratchError, setScratchError] = createSignal<string | null>(null)
  const [running, setRunning] = createSignal(false)
  const [savedQueries, setSavedQueries] = createSignal<DatabaseSavedQuery[]>([])
  /** The name of the saved query last loaded into the editor, which Save offers to overwrite. */
  const [loadedName, setLoadedName] = createSignal('')
  /** The SQL the Save dialog is saving, while it's open. */
  const [saving, setSaving] = createSignal<string | null>(null)
  const [generating, setGenerating] = createSignal(false)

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
      setSource(null)
      setActive(null)
      setInserting(false)
    })
    try {
      const result = await props.api.post<DatabaseConnection>(`${base}/connect`)
      if (mine !== connection) return
      batch(() => {
        setDatabase(result.database)
        setFailure(null)
        setStartError(null)
        setStatus('connected')
      })
      await loadTables()
    } catch (e) {
      if (mine !== connection) return
      if (status() === 'connected') return setError(messageOf(e))
      batch(() => {
        setFailure(connectFailure(e))
        setStatus('failed')
      })
    }
  }

  let disposed = false
  /** Connects, trying again while nothing answers yet, for a database whose containers just started. */
  const connectOnceUp = async () => {
    for (let attempt = 0; attempt < START_ATTEMPTS; attempt++) {
      if (attempt) await new Promise((resolve) => setTimeout(resolve, START_RETRY_MS))
      if (disposed || status() === 'connected') return
      await connect()
      if (failure()?.error !== 'database_unreachable' || status() === 'connected') return
    }
  }

  const startContainers = async () => {
    const containers = props.containers
    if (!containers || starting()) return
    batch(() => {
      setStarting(true)
      setStartError(null)
    })
    try {
      await containers.start()
    } catch (e) {
      return setStartError(messageOf(e))
    } finally {
      setStarting(false)
    }
    await connectOnceUp()
  }

  const loadScratch = async () => {
    try {
      const { sql } = await props.api.get<DatabaseScratch>(`${base}/scratch`)
      setScratch(new CodeDocument('scratch', { text: sql, path: 'scratch.sql', save: (text) => props.api.put(`${base}/scratch`, { sql: text }) }))
    } catch (e) {
      setScratchError(messageOf(e))
    }
  }

  const query = (table: DatabaseTable) => new URLSearchParams({ schema: table.schema, name: table.name })

  const openTable = async (table: DatabaseTable) => {
    const mine = ++selection
    const editor = scratch()
    const expectedText = editor?.text()
    batch(() => {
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
        setSelected(table)
        setResult(tableResult(page))
        setSource({ table, columns })
      })
      editor?.replace(`SELECT * FROM ${relation(table)} LIMIT ${MAX_ROWS};`, { expectedText })
    } catch (e) {
      if (mine === selection) setError(messageOf(e))
    }
  }

  const keyOf = (row: DatabaseCell[]): DatabaseKey => {
    const page = result()!
    return Object.fromEntries(source()!.columns.filter((c) => c.primaryKey).map((c) => [c.name, row[page.columns.indexOf(c.name)] ?? '']))
  }
  const sameKey = (a: DatabaseKey, b: DatabaseKey) => Object.keys(a).every((name) => a[name] === b[name])

  /**
   * Runs a row edit, which calls `wrote` after each statement with the key of the row to reopen. Then
   * reloads the table's rows and reopens that row, if it's still there. An edit that fails after writing
   * something reloads too, so the grid never shows values the database no longer has.
   */
  const write = async (work: (table: DatabaseTable, wrote: (reopen: DatabaseKey | null) => void) => Promise<void>) => {
    const from = source()
    if (!from) return
    const mine = selection
    const written: { reopen?: DatabaseKey | null } = {}
    let failure: unknown = null
    setBusy(true)
    try {
      await work(from.table, (reopen) => (written.reopen = reopen))
    } catch (e) {
      failure = e
    }
    try {
      if ('reopen' in written) {
        const reopen = written.reopen
        const page = await props.api.get<DatabaseRows>(`${base}/rows?${query(from.table)}`)
        if (mine !== selection) return
        batch(() => {
          setInserting(false)
          setResult(tableResult(page))
          const index = reopen ? page.rows.findIndex((row) => sameKey(keyOf(row), reopen)) : -1
          setActive(index < 0 ? null : index)
        })
      }
    } catch (e) {
      failure ??= e
    } finally {
      setBusy(false)
    }
    if (mine === selection) setError(failure === null ? null : messageOf(failure))
  }

  const save = (row: DatabaseCell[], edits: Array<[string, DatabaseCell]>) =>
    write(async (table, wrote) => {
      const key = keyOf(row)
      for (const [column, value] of edits) {
        await props.api.post(`${base}/update`, { ...table, column, value, key: { ...key } } satisfies DatabaseUpdate)
        if (column in key) key[column] = value ?? ''
        wrote({ ...key })
      }
    })
  const insert = (values: Record<string, DatabaseCell>) =>
    write(async (table, wrote) => {
      await props.api.post(`${base}/insert`, { ...table, values } satisfies DatabaseInsert)
      wrote(null)
    })
  const remove = (row: DatabaseCell[]) =>
    write(async (table, wrote) => {
      await props.api.post(`${base}/delete`, { ...table, key: keyOf(row) } satisfies DatabaseDelete)
      wrote(null)
    })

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
        setResult(queryResult(outcome))
        setSource(null)
        setSelected(null)
        setActive(null)
        setInserting(false)
        setError(null)
      })
    } catch (e) {
      if (mine === selection) setError(messageOf(e))
    } finally {
      setRunning(false)
    }
  }
  const loadSavedQueries = async () => {
    try {
      setSavedQueries(await props.api.get<DatabaseSavedQuery[]>(`${base}/queries`))
    } catch (e) {
      setError(messageOf(e))
    }
  }
  const saveQuery = async (query: DatabaseSaveQuery) => {
    const saved = await props.api.post<DatabaseSavedQuery>(`${base}/queries`, query)
    setLoadedName(saved.name)
    await loadSavedQueries()
  }
  const loadQuery = (query: DatabaseSavedQuery) => {
    if (scratch()?.replace(query.sql)) setLoadedName(query.name)
  }
  const deleteQuery = async (query: DatabaseSavedQuery) => {
    try {
      await props.api.del(`${base}/queries/${query.id}`)
    } catch (e) {
      return setError(messageOf(e))
    }
    if (loadedName() === query.name) setLoadedName('')
    await loadSavedQueries()
  }

  /** Generated SQL replaces the editor's text only if nobody changed it while Claude was writing. */
  const generate = async (request: DatabaseGenerate) => {
    const editor = scratch()
    if (!editor) return
    const expectedText = editor.text()
    const { sql } = await props.api.post<DatabaseGenerated>(`${base}/generate`, request)
    if (!editor.replace(sql, { expectedText })) throw new Error('The query changed while generating. Generate again.')
  }

  const runKeys = Prec.highest(keymap.of([{ key: 'Mod-Enter', preventDefault: true, run: () => (void run(), true) }]))
  const editorExtensions = [runKeys, sqlCompletions((body) => props.api.post<DatabaseCompletions>(`${base}/completions`, body))]

  onMount(() => {
    void connect()
    void loadScratch()
    void loadSavedQueries()
  })
  onCleanup(props.api.on('database:saved-queries-changed', (payload: DatabaseSavedQueriesChanged) => {
    if (payload.projectId === props.projectId) void loadSavedQueries()
  }))
  onCleanup(props.api.on('database:schema-changed', (payload: DatabaseSchemaChanged) => {
    if (payload.worktreeId === props.worktreeId && status() === 'connected') void loadTables().catch((e: unknown) => setError(messageOf(e)))
  }))
  const retryOnFocus = () => {
    if (status() === 'failed') void connect()
  }
  window.addEventListener('focus', retryOnFocus)
  onCleanup(() => window.removeEventListener('focus', retryOnFocus))
  createEffect(on(() => props.containers?.running ?? 0, (running, before) => {
    if (before !== undefined && running > before && status() === 'failed') void connectOnceUp()
  }))
  onCleanup(() => {
    disposed = true
    connection++
    selection++
    void props.api.post(`${base}/disconnect`).catch(() => {})
  })

  const hasKey = () => !!source()?.columns.some((c) => c.primaryKey)
  const activeRow = () => {
    const index = active()
    return index === null ? undefined : result()?.rows[index]
  }

  return (
    <div class="database">
      <DatabaseToolbar
        status={status()}
        database={database()}
        savedQueries={savedQueries()}
        editorReady={!!scratch()}
        running={running()}
        onLoadQuery={loadQuery}
        onDeleteQuery={(query) => void deleteQuery(query)}
        onSave={() => {
          const sql = scratch()?.text().trim()
          if (sql) setSaving(sql)
        }}
        onGenerate={() => setGenerating(true)}
        onRun={() => void run()}
        onReconnect={() => void connect()}
      />
      <Show when={saving()}>
        {(sql) => <SaveQueryDialog sql={sql()} name={loadedName()} existing={savedQueries()} save={saveQuery} onClose={() => setSaving(null)} />}
      </Show>
      <Show when={generating()}>
        <GenerateSqlDialog queries={savedQueries()} generate={generate} onClose={() => setGenerating(false)} />
      </Show>
      <Show
        when={status() === 'connected' || !failure()}
        fallback={
          <NotConnected
            failure={failure()!}
            retrying={status() === 'connecting'}
            stoppedContainers={(props.containers?.stopped ?? 0) > 0}
            starting={starting()}
            startError={startError()}
            onRetry={() => void connect()}
            onStartContainers={() => void startContainers()}
            onOpenSettings={props.onOpenSettings}
            onAskClaude={props.onAskClaude}
          />
        }
      >
        <div class="database-console">
          <Show when={scratch()} fallback={<Show when={scratchError()}>{(message) => <div class="database-alert"><Alert>{message()}</Alert></div>}</Show>}>
            {(editor) => (
              <>
                <CodeEditor document={editor()} label="SQL query" extensions={editorExtensions} />
                <Show when={editor().error()}>{(message) => <div class="database-console-error" role="alert">{`Couldn't save the query: ${message()}`}</div>}</Show>
              </>
            )}
          </Show>
        </div>
        <div class="database-body">
          <div class="database-list">
            <Show when={status() === 'connected'}>
              <TableList tables={tables()} selected={selected()} onOpen={(table) => void openTable(table)} />
            </Show>
          </div>
          <PanelResize id="database-list" label="Resize the table list" min={180} />
          <div class="database-detail">
            <Show when={error()}>{(message) => <div class="database-alert"><Alert>{message()}</Alert></div>}</Show>
            <Show when={result()} fallback={<Show when={!error()}><EmptyState icon="database" title="Choose a table, or run a query" /></Show>}>
              {(page) => (
                <>
                  <div class="database-footer">
                    <span>{page().footer}</span>
                    <span class="spacer" />
                    <Show when={hasKey()}>
                      <Button variant="quiet" icon="plus" disabled={busy()} onClick={() => batch(() => { setActive(null); setInserting(true) })}>Add row</Button>
                    </Show>
                  </div>
                  <div class="database-result">
                    <ResultGrid columns={page().columns} rows={page().rows} active={active()} onSelect={(index) => batch(() => { setInserting(false); setActive(index) })} />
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
      </Show>
    </div>
  )
}
