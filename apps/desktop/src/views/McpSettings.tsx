import { createResource, createSignal, For, Show } from 'solid-js'
import type { McpConfigScope, McpServers, McpServerSummary } from '@gouda/plugin-agents/contract/mcp.ts'
import { Badge, Button, Label, type Tone } from '@gouda/ui/kit.tsx'
import { useApp } from '../state/app.tsx'

const SCOPES: Record<McpConfigScope['scope'], { label: string; about: string }> = {
  user: { label: 'User', about: 'Yours, in every folder.' },
  local: { label: 'Local', about: 'Yours, in this worktree’s folder only.' },
  project: { label: 'Project', about: 'The project’s, shared through the repo.' },
}

const STATUS: Record<McpServerSummary['status'], { word: string; tone: Tone }> = {
  enabled: { word: 'on', tone: 'ok' },
  disabled: { word: 'off', tone: 'muted' },
  invalid: { word: 'invalid', tone: 'danger' },
}

const home = (path: string) => path.replace(/^\/Users\/[^/]+/, '~')

/**
 * The MCP servers a worktree's Claude sessions load: Gouda's own, then the user, local and project ones Claude Code's
 * config gives the worktree's folder. Read-only; `claude mcp` changes them.
 */
export function McpSettings() {
  const app = useApp()
  const live = () => app.data.worktrees.filter((w) => w.archivedAt == null && !w.provisioning)
  const [picked, setPicked] = createSignal<string | null>(null)
  const worktreeId = () => {
    const id = picked() ?? app.worktree()?.id
    return live().some((w) => w.id === id) ? id : live()[0]?.id
  }
  const [servers, { refetch }] = createResource(worktreeId, (id) => app.api.get<McpServers>(`/v1/worktrees/${id}/mcp-servers`))
  const projectName = (projectId: string) => app.data.projects.find((p) => p.id === projectId)?.name ?? ''

  return (
    <>
      <div class="settings-inline">
        <select class="g-input" aria-label="Worktree" value={worktreeId() ?? ''} disabled={!live().length} onChange={(e) => setPicked(e.currentTarget.value)}>
          <For each={live()}>{(w) => <option value={w.id}>{`${projectName(w.projectId)} / ${w.name}`}</option>}</For>
        </select>
        <Button variant="outline" icon="refresh" onClick={() => void refetch()} disabled={!worktreeId()}>rescan</Button>
      </div>
      <Show when={!live().length}><span class="g-field-hint">Add a project to see the servers its sessions load.</span></Show>
      <Show when={servers.error}><span class="g-field-error" role="alert">{String(servers.error?.message ?? servers.error)}</span></Show>
      <Show when={servers.latest}>
        {(listed) => (
          <>
            <Label>Gouda</Label>
            <section class="settings-list" aria-label="Gouda">
              <div class="settings-row">
                <span class="settings-row-name">{listed().gouda.name}</span>
                <span class="settings-row-detail">{listed().gouda.tools.join(', ')}</span>
                <Badge tone="accent">built in</Badge>
              </div>
            </section>
            <For each={listed().scopes}>
              {(scope) => (
                <>
                  <div class="settings-scope">
                    <Label>{SCOPES[scope.scope].label}</Label>
                    <span class="g-field-hint" title={scope.file}>{SCOPES[scope.scope].about} {home(scope.file)}</span>
                  </div>
                  <Show when={scope.error}><span class="g-field-error">{scope.error}</span></Show>
                  <section class="settings-list" aria-label={`${SCOPES[scope.scope].label} servers`}>
                    <For each={scope.servers} fallback={<div class="settings-row settings-row-empty">None</div>}>
                      {(server) => (
                        <div class="settings-row">
                          <span class="settings-row-name">{server.name}</span>
                          <span class="settings-row-detail" title={serverDetail(server)}>{server.command ?? server.url ?? ''}</span>
                          <Badge tone="neutral">{server.transport === 'unknown' ? '?' : server.transport}</Badge>
                          <Badge tone={STATUS[server.status].tone}>{STATUS[server.status].word}</Badge>
                        </div>
                      )}
                    </For>
                  </section>
                </>
              )}
            </For>
            <span class="g-field-hint">Add or remove these with <code>claude mcp</code>. Values that look secret are hidden.</span>
          </>
        )}
      </Show>
    </>
  )
}

/** The whole command or URL, with its environment and headers, for the row's tooltip. */
function serverDetail(server: McpServerSummary): string {
  const pairs = (values?: Record<string, string>) => Object.entries(values ?? {}).map(([k, v]) => `${k}=${v}`).join(' ')
  return [server.command ?? server.url, server.env && `env: ${pairs(server.env)}`, server.headers && `headers: ${pairs(server.headers)}`].filter(Boolean).join('\n')
}
