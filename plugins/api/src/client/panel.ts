import { batch, createRoot, createSignal, type Accessor } from 'solid-js'
import { messageOf } from '@gouda/ui/errors.ts'
import type { ApiBuiltins, ApiRequest, ApiRequests, ApiRequestSpec, ApiRequestsChanged, ApiSaveVariable, ApiScope, ApiVariable, ApiVariableKind, ApiVariablesChanged, SendResult } from '../contract.ts'
import { fromCurl, groupByFolder, toCurl } from '../model.ts'
import type { ApiToolApi } from './api.ts'

/** A request as the tool edits it: what it sends, and its name and home. */
export type Draft = ApiRequestSpec & { name: string; folder: string; scope: ApiScope }

export const emptyDraft = (): Draft => ({ name: 'New request', folder: '', scope: 'project', method: 'GET', url: '', headers: [], bodyMode: 'none', body: '', auth: { mode: 'none' }, vars: {} })

export const toDraft = (row: ApiRequest): Draft => ({
  name: row.name, folder: row.folder, scope: row.worktreeId ? 'worktree' : 'project',
  method: row.method, url: row.url, headers: row.headers, bodyMode: row.bodyMode, body: row.body, auth: row.auth, vars: row.vars,
})

export const specOf = (d: Draft): ApiRequestSpec => ({ method: d.method, url: d.url, headers: d.headers, bodyMode: d.bodyMode, body: d.body, auth: d.auth, vars: d.vars })

const same = (a: Draft, b: Draft) => JSON.stringify(a) === JSON.stringify(b)

/**
 * One request open in the tool, saved or not: its edits, what they started from, and its last response.
 * It lives as long as the tool's state for the worktree, so leaving the tool keeps it.
 */
export type Entry = {
  key: string
  id: Accessor<string | null>
  draft: Accessor<Draft>
  baseline: Accessor<Draft>
  dirty(): boolean
  result: Accessor<SendResult | null>
  /** Why the last send went nowhere: a refusal, or the service unreachable. */
  error: Accessor<string | null>
  sending: Accessor<boolean>
}

type LiveEntry = Entry & {
  setId(id: string | null): void
  setDraft(draft: Draft): void
  setBaseline(draft: Draft): void
  setResult(result: SendResult | null): void
  setError(error: string | null): void
  setSending(sending: boolean): void
  controller: AbortController | null
}

let keys = 0

function createEntry(draft: Draft, id: string | null = null, baseline = draft): LiveEntry {
  const [entryId, setId] = createSignal(id)
  const [current, setDraft] = createSignal(draft)
  const [base, setBaseline] = createSignal(baseline)
  const [result, setResult] = createSignal<SendResult | null>(null)
  const [error, setError] = createSignal<string | null>(null)
  const [sending, setSending] = createSignal(false)
  return {
    key: `entry-${++keys}`,
    id: entryId, draft: current, baseline: base, result, error, sending,
    dirty: () => !same(current(), base()),
    setId, setDraft, setBaseline, setResult, setError, setSending,
    controller: null,
  }
}

/** A project variable as the editor holds it, saved or not. */
export type VariableRow = { key: string; id: string | null; name: string; kind: ApiVariableKind; value: string; enabled: boolean; hasValue: boolean }

const rowOf = (v: ApiVariable): VariableRow => ({ key: v.id, id: v.id, name: v.name, kind: v.kind, value: v.value, enabled: v.enabled, hasValue: v.hasValue })

export type View = 'requests' | 'variables'

function buildPanel(client: ApiToolApi, worktreeId: string, projectId: string) {
  let api = client
  const base = `/v1/worktrees/${worktreeId}/api`
  const [view, setView] = createSignal<View>('requests')
  const [lists, setLists] = createSignal<ApiRequests>({ worktree: [], project: [] })
  const [loaded, setLoaded] = createSignal(false)
  const [listError, setListError] = createSignal<string | null>(null)
  const first = createEntry(emptyDraft())
  const [entries, setEntries] = createSignal<LiveEntry[]>([first])
  const [active, setActive] = createSignal<LiveEntry>(first)
  const [saving, setSaving] = createSignal(false)
  const [saveOpen, setSaveOpen] = createSignal(false)
  const [notice, setNotice] = createSignal<string | null>(null)
  let wanted: string | null = null

  const rows = () => [...lists().worktree, ...lists().project]
  const entryFor = (id: string) => entries().find((e) => e.id() === id)
  /** A new request nobody has touched, which gives way to whatever opens next. */
  const blank = (entry: LiveEntry) => entry.id() === null && !entry.dirty()

  const show = (entry: LiveEntry) => {
    const leaving = active()
    batch(() => {
      setEntries((list) => [...list.filter((e) => e !== leaving || !blank(leaving) || e === entry), ...(list.includes(entry) ? [] : [entry])])
      setActive(entry)
      setView('requests')
    })
  }

  const open = (row: ApiRequest) => show(entryFor(row.id) ?? createEntry(toDraft(row), row.id))

  const openById = (id: string) => {
    const row = rows().find((r) => r.id === id)
    if (row) return open(row)
    wanted = id
  }

  /** A new request, blank or a copy of `from`. */
  const startNew = (from?: ApiRequest) => {
    const draft = from ? { ...toDraft(from), name: `${from.name} copy` } : emptyDraft()
    show(createEntry(draft, null, from ? emptyDraft() : draft))
  }

  /** Closes an unsaved request, losing its edits. */
  const discard = (entry: Entry) => {
    const live = entry as LiveEntry
    live.controller?.abort()
    const rest = entries().filter((e) => e !== live)
    batch(() => {
      if (active() === live) {
        const next = rest[0] ?? createEntry(emptyDraft())
        setEntries(rest.length ? rest : [next])
        setActive(next)
      } else setEntries(rest)
    })
  }

  /**
   * Brings in the saved lists. An open request that's unchanged follows its saved copy; one with
   * edits keeps them, and if its saved copy is gone it stays open as a new request.
   */
  const refresh = async () => {
    let next: ApiRequests
    try {
      next = await api.get<ApiRequests>(`${base}/requests`)
    } catch (e) {
      setListError(messageOf(e))
      return
    }
    const byId = new Map([...next.worktree, ...next.project].map((r) => [r.id, r]))
    batch(() => {
      setLists(next)
      setLoaded(true)
      setListError(null)
      const keep: LiveEntry[] = []
      for (const entry of entries()) {
        const id = entry.id()
        if (id === null) {
          keep.push(entry)
          continue
        }
        const row = byId.get(id)
        if (row) {
          const saved = toDraft(row)
          if (!entry.dirty()) entry.setDraft(saved)
          entry.setBaseline(saved)
          keep.push(entry)
        } else if (entry.dirty()) {
          entry.setId(null)
          entry.setBaseline(emptyDraft())
          keep.push(entry)
        }
      }
      if (!keep.includes(active())) {
        const fresh = createEntry(emptyDraft())
        keep.unshift(fresh)
        setActive(fresh)
      }
      setEntries(keep)
    })
    if (wanted) {
      const id = wanted
      wanted = null
      const row = byId.get(id)
      if (row) open(row)
    }
  }

  const patch = (change: Partial<Draft>) => {
    const entry = active()
    entry.setDraft({ ...entry.draft(), ...change })
  }

  /** Fills the request in from a pasted curl command. False when the text isn't one. */
  const importCurl = (text: string): boolean => {
    const parsed = fromCurl(text)
    if (!parsed) return false
    patch(parsed)
    return true
  }

  /**
   * Saves the request on screen, under `target`'s name and home when given. A new one asks for them
   * first, through the dialog. Throws what the service said, for the dialog to show.
   */
  const save = async (target?: Pick<Draft, 'name' | 'folder' | 'scope'>) => {
    const entry = active()
    const submitted = entry.draft()
    const body: Draft = { ...submitted, ...target }
    if (body.scope === 'worktree') body.folder = ''
    const id = entry.id()
    setSaving(true)
    try {
      const saved = id ? await api.put<ApiRequest>(`${base}/requests/${id}`, body) : await api.post<ApiRequest>(`${base}/requests`, body)
      const next = toDraft(saved)
      batch(() => {
        entry.setId(saved.id)
        entry.setBaseline(next)
        entry.setDraft(entry.draft() === submitted ? next : { ...entry.draft(), name: next.name, folder: next.folder, scope: next.scope })
        setSaveOpen(false)
      })
      await refresh()
    } finally {
      setSaving(false)
    }
  }

  /** ⌘S and the Save button: straight through for a saved request, the dialog for a new one. */
  const saveOrAsk = async () => {
    if (!active().id()) return setSaveOpen(true)
    try {
      await save()
    } catch (e) {
      setNotice(messageOf(e))
    }
  }

  const remove = async (row: ApiRequest) => {
    try {
      await api.del(`${base}/requests/${row.id}`)
    } catch (e) {
      return setNotice(messageOf(e))
    }
    const entry = entryFor(row.id)
    if (entry) discard(entry)
    await refresh()
  }

  const send = async () => {
    const entry = active()
    const draft = entry.draft()
    if (!draft.url.trim()) return entry.setError('Enter a URL to send the request to.')
    entry.controller?.abort()
    const controller = new AbortController()
    entry.controller = controller
    batch(() => {
      entry.setSending(true)
      entry.setError(null)
    })
    try {
      const result = await api.post<SendResult>(`${base}/send`, specOf(draft), { signal: controller.signal })
      if (entry.controller === controller) entry.setResult(result)
    } catch (e) {
      if (!controller.signal.aborted && entry.controller === controller) entry.setError(messageOf(e))
    } finally {
      if (entry.controller === controller) {
        entry.controller = null
        entry.setSending(false)
      }
    }
  }

  const cancel = () => {
    const entry = active()
    if (!entry.controller) return
    entry.controller.abort()
    entry.controller = null
    entry.setSending(false)
    void api.post(`${base}/cancel`).catch(() => {})
  }

  const curl = () => toCurl(active().draft())

  const [variables, setVariables] = createSignal<VariableRow[] | null>(null)
  const [variablesError, setVariablesError] = createSignal<string | null>(null)
  const [builtins, setBuiltins] = createSignal<ApiBuiltins>({})
  const [busyVariables, setBusyVariables] = createSignal<string[]>([])
  const variablesPath = `/v1/projects/${projectId}/api/variables`

  /** Brings in the project's variables, keeping rows with edits that haven't been saved. */
  const loadVariables = async () => {
    try {
      const [list, values] = await Promise.all([api.get<ApiVariable[]>(variablesPath), api.get<ApiBuiltins>(`${base}/builtins`)])
      const saved = list.map(rowOf)
      const held = (variables() ?? []).filter((row) => {
        if (!row.id) return true
        const now = list.find((v) => v.id === row.id)
        return now && JSON.stringify(rowOf(now)) !== JSON.stringify(row)
      })
      batch(() => {
        setVariables([...saved.map((row) => held.find((h) => h.id === row.id) ?? row), ...held.filter((h) => !h.id)])
        setBuiltins(values)
        setVariablesError(null)
      })
    } catch (e) {
      setVariablesError(messageOf(e))
    }
  }

  const editVariable = (key: string, change: Partial<VariableRow>) =>
    setVariables((list) => (list ?? []).map((row) => (row.key === key ? { ...row, ...change } : row)))

  const addVariable = () => setVariables((list) => [...(list ?? []), { key: `new-${++keys}`, id: null, name: '', kind: 'value', value: '', enabled: true, hasValue: false }])

  const busy = (key: string, on: boolean) => setBusyVariables((list) => (on ? [...list, key] : list.filter((k) => k !== key)))

  const saveVariable = async (key: string) => {
    const row = variables()?.find((r) => r.key === key)
    if (!row) return
    busy(key, true)
    try {
      const body: ApiSaveVariable = { name: row.name.trim(), kind: row.kind, value: row.value, enabled: row.enabled }
      const saved = row.id ? await api.put<ApiVariable>(`${variablesPath}/${row.id}`, body) : await api.post<ApiVariable>(variablesPath, body)
      batch(() => {
        setVariables((list) => (list ?? []).map((r) => (r.key === key ? { ...rowOf(saved), key } : r)))
        setVariablesError(null)
      })
    } catch (e) {
      setVariablesError(messageOf(e))
    } finally {
      busy(key, false)
    }
  }

  const removeVariable = async (key: string) => {
    const row = variables()?.find((r) => r.key === key)
    if (!row) return
    if (row.id) {
      try {
        await api.del(`${variablesPath}/${row.id}`)
      } catch (e) {
        return setVariablesError(messageOf(e))
      }
    }
    setVariables((list) => (list ?? []).filter((r) => r.key !== key))
  }

  const changed = (payload: ApiRequestsChanged | ApiVariablesChanged, channel: string) => {
    if (payload.projectId !== projectId) return
    if (channel === 'api:requests-changed') void refresh()
    else if (variables()) void loadVariables()
  }
  let unsubscribe: Array<() => void> = []
  const subscribe = () => {
    unsubscribe = [api.on('api:requests-changed', changed), api.on('api:variables-changed', changed), api.on('socket:reconnected', () => void refresh())]
  }
  subscribe()
  void refresh()

  return {
    worktreeId,
    projectId,
    view,
    setView: (next: View) => {
      setView(next)
      if (next === 'variables') void loadVariables()
    },
    lists,
    loaded,
    listError,
    groups: () => groupByFolder(lists().project),
    folders: () => [...new Set(lists().project.map((r) => r.folder).filter(Boolean))].sort(),
    /** Requests not saved yet: those with edits, and the one on screen. */
    drafts: (): Entry[] => entries().filter((e) => e.id() === null && (e.dirty() || e === active())),
    active: active as Accessor<Entry>,
    entryFor: entryFor as (id: string) => Entry | undefined,
    open,
    /** Shows a request already open, such as an unsaved one. */
    select: (entry: Entry) => show(entry as LiveEntry),
    openById,
    startNew,
    discard,
    refresh,
    patch,
    importCurl,
    save,
    saveOrAsk,
    saving,
    saveOpen,
    setSaveOpen,
    remove,
    send,
    cancel,
    curl,
    notice,
    setNotice,
    variables,
    variablesError,
    builtins,
    busyVariables,
    loadVariables,
    editVariable,
    addVariable,
    saveVariable,
    removeVariable,
    /** Moves onto the client of a restarted service, keeping everything open. */
    rebind: (next: ApiToolApi) => {
      if (next === api) return
      for (const off of unsubscribe) off()
      api = next
      subscribe()
      void refresh()
      if (variables()) void loadVariables()
    },
    dispose: () => {
      for (const off of unsubscribe) off()
      for (const entry of entries()) entry.controller?.abort()
    },
  }
}

export type ApiPanel = ReturnType<typeof buildPanel>

const panels = new Map<string, { panel: ApiPanel; dispose(): void }>()

/**
 * The API tool's state for a worktree, made on first use and kept while the app runs, so the requests
 * open in it, their edits and their responses are still there when the tool comes back.
 */
export function apiPanel(api: ApiToolApi, worktreeId: string, projectId: string): ApiPanel {
  const held = panels.get(worktreeId)
  if (held) {
    held.panel.rebind(api)
    return held.panel
  }
  return createRoot((dispose) => {
    const panel = buildPanel(api, worktreeId, projectId)
    panels.set(worktreeId, {
      panel,
      dispose: () => {
        panel.dispose()
        dispose()
      },
    })
    return panel
  })
}

/** Forgets every worktree's state, for tests. */
export function resetApiPanels(): void {
  for (const { dispose } of panels.values()) dispose()
  panels.clear()
}
