import { cleanup, fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { codeEditor } from '@gouda/ui/code-editor/testing.ts'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import type { ApiRequest, ApiRequests, ApiVariable, SendResult } from '@gouda/plugin-api/contract.ts'
import { resetApiPanels } from '@gouda/plugin-api/client/panel.ts'
import { ApiError } from '../src/api/client.ts'
import { StaticServiceProvider } from '../src/api/service.tsx'
import { App } from '../src/App.tsx'
import { AppProvider } from '../src/state/app.tsx'
import { Shell } from '../src/shell/Shell.tsx'
import { fakeApi } from './fake-api.ts'

beforeEach(() => {
  globalThis.localStorage?.clear?.()
})
afterEach(() => {
  cleanup()
  resetApiPanels()
})

const project: Project = {
  id: 'p1', name: 'Alpha', slug: 'alpha', repoPath: '/code/alpha', colour: '#ff9357', label: null, iconPath: null, iconBackground: false, githubRepo: null, baseRemote: 'origin', defaultBranch: 'main', postCreateCommand: null, testPatterns: null, order: 0, createdAt: 0,
}
const worktree: Worktree = {
  id: 'w1', projectId: 'p1', name: 'feature', branch: 'feature', path: '/code/feature', isPrimary: false, archivedAt: null, prNumber: null, provisioning: null, order: 0, createdAt: 0,
}
const saved = (over: Partial<ApiRequest>): ApiRequest => ({
  id: 'r1', projectId: 'p1', worktreeId: null, folder: '', name: 'Health', method: 'GET', url: 'http://localhost:3000/health', headers: [], bodyMode: 'none', body: '', auth: { mode: 'none' }, vars: {}, createdAt: 1, updatedAt: 1, ...over,
})
const HEALTH = saved({})
const LOGIN = saved({ id: 'r2', name: 'Log in', folder: 'auth', method: 'POST', url: '{{BASE}}/login', bodyMode: 'json', body: '{"user":"a"}' })
const MINE = saved({ id: 'r3', name: 'Scratch', worktreeId: 'w1', method: 'DELETE', url: 'http://localhost:3000/x' })
const REQUESTS = '/v1/worktrees/w1/api/requests'
const SEND = 'POST /v1/worktrees/w1/api/send'
const ok = (body: unknown, status = 200): SendResult => ({
  ok: true, status, statusText: status === 200 ? 'OK' : 'Created', url: 'http://localhost:3000/health', redirected: false,
  headers: [['content-type', 'application/json'], ['x-id', '7']], bodyBase64: Buffer.from(JSON.stringify(body)).toString('base64'), size: 11, truncated: false, durationMs: 42,
  timeline: [{ label: 'Request', detail: 'GET http://localhost:3000/health', group: 'sent' }, { label: 'Status', detail: '200 OK', group: 'received' }],
})

function mount(options: { requests?: ApiRequests; app?: boolean } = {}) {
  const fake = fakeApi({
    '/v1/projects': [project],
    '/v1/worktrees': [worktree],
    '/v1/git/status': {}, '/v1/github/prs': {}, '/v1/sessions': [],
    [REQUESTS]: options.requests ?? { worktree: [MINE], project: [LOGIN, HEALTH] },
    '/v1/projects/p1/api/variables': [] as ApiVariable[],
    '/v1/worktrees/w1/api/builtins': { worktree: '/code/feature', branch: 'feature' },
  })
  render(() => (
    <StaticServiceProvider client={fake.api}>
      {options.app ? <App /> : <AppProvider api={fake.api}><Shell /></AppProvider>}
    </StaticServiceProvider>
  ))
  return fake
}

const wtRow = () => [...document.querySelectorAll<HTMLElement>('.wt-row')].find((r) => r.querySelector('.wt-name')?.textContent === 'feature')
async function open(fake = mount()) {
  await waitFor(() => expect(wtRow()).toBeTruthy())
  fireEvent.click(wtRow()!)
  await waitFor(() => expect(document.querySelector('.tool[title="API"]')).toBeTruthy())
  fireEvent.click(document.querySelector<HTMLButtonElement>('.tool[title="API"]')!)
  await waitFor(() => expect(url()).toBeTruthy())
  return fake
}

const url = () => document.querySelector<HTMLInputElement>('input[aria-label="URL"]')!
const method = () => document.querySelector<HTMLSelectElement>('select[aria-label="Method"]')!
const rows = () => [...document.querySelectorAll('.api-rows > .g-label, .api-rows .api-folder, .api-row .api-row-main')].map((e) => e.textContent!.trim())
const rowButton = (name: string) => [...document.querySelectorAll<HTMLElement>('.api-row-main')].find((b) => b.querySelector('.api-row-name')?.textContent === name)!
const tab = (label: string) => [...document.querySelectorAll<HTMLElement>('.api-request [role="tab"]')].find((t) => t.textContent!.startsWith(label))!
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"][aria-label="Save request"]')
const type = (input: HTMLInputElement, value: string) => fireEvent.input(input, { target: { value } })

test('the list shows what isn’t saved, the worktree’s own requests, and the project’s by folder', async () => {
  await open()
  await waitFor(() => expect(rows()).toEqual(['Unsaved', 'GETNew request', 'This worktree', 'DELScratch', 'Project', 'GETHealth', 'auth', 'POSTLog in']))
  fireEvent.click(rowButton('Log in'))
  expect(url().value).toBe('{{BASE}}/login')
  expect(method().value).toBe('POST')
  expect(rows()).not.toContain('Unsaved')
  expect(document.querySelector('.api-name')!.textContent).toBe('auth/Log in')
  fireEvent.input(document.querySelector('input[aria-label="Filter requests"]')!, { target: { value: 'scr' } })
  expect(rows()).toEqual(['This worktree', 'DELScratch'])
})

test('⌘↵ sends the request and shows what came back', async () => {
  const fake = await open()
  fake.routes[SEND] = () => ok({ status: 'up' })
  type(url(), 'http://localhost:3000/health?verbose=1')
  fireEvent.keyDown(url(), { key: 'Enter', metaKey: true })
  await waitFor(() => expect(document.querySelector('.api-status .g-badge')?.textContent).toBe('200 OK'))
  expect(fake.calls).toContainEqual({ method: 'POST', path: '/v1/worktrees/w1/api/send', body: { method: 'GET', url: 'http://localhost:3000/health?verbose=1', headers: [], bodyMode: 'none', body: '', auth: { mode: 'none' }, vars: {} } })
  await waitFor(() => expect(codeEditor(document, 'Response body').text()).toBe('{\n  "status": "up"\n}'))
  expect(document.querySelector('.api-status')!.textContent).toContain('42 ms')
  expect(tab('Params').textContent).toBe('Params1')
  fireEvent.click([...document.querySelectorAll<HTMLElement>('.api-response [role="tab"]')].find((t) => t.textContent!.startsWith('Headers'))!)
  expect([...document.querySelectorAll('.api-response dt')].map((d) => d.textContent)).toEqual(['content-type', 'x-id'])
})

test('a refused send says why, and Enter in the URL sends too', async () => {
  const fake = await open()
  fake.routes[SEND] = new ApiError(422, 'send_refused', "{{BASE}} isn't a variable in this project. Add it under Variables.")
  type(url(), '{{BASE}}/x')
  fireEvent.keyDown(url(), { key: 'Enter' })
  await waitFor(() => expect(document.querySelector('.api-response .g-alert')?.textContent).toContain("{{BASE}} isn't a variable"))
})

test('pasting a curl command into the URL fills the whole request in', async () => {
  await open()
  const paste = new Event('paste', { bubbles: true, cancelable: true }) as Event & { clipboardData: unknown }
  paste.clipboardData = { getData: () => `curl -X PUT 'https://api.test/items/1' -H 'Authorization: Bearer t' -d '{"done":true}'` }
  url().dispatchEvent(paste)
  expect(paste.defaultPrevented).toBe(true)
  expect(url().value).toBe('https://api.test/items/1')
  expect(method().value).toBe('PUT')
  expect(tab('Headers').textContent).toBe('Headers1')
  fireEvent.click(tab('Body'))
  expect(document.querySelector<HTMLSelectElement>('select[aria-label="Body type"]')!.value).toBe('json')
  await waitFor(() => expect(codeEditor(document, 'Request body').text()).toBe('{"done":true}'))
})

test('saving a new request asks where to keep it, then lists it there', async () => {
  const fake = await open(mount({ requests: { worktree: [], project: [HEALTH] } }))
  type(url(), 'http://localhost:3000/users')
  fireEvent.keyDown(url(), { key: 's', metaKey: true })
  await waitFor(() => expect(dialog()).toBeTruthy())
  const name = dialog()!.querySelector<HTMLInputElement>('input[aria-label="Name"]')!
  expect(name.value).toBe('')
  type(name, 'List users')
  type(dialog()!.querySelector<HTMLInputElement>('input[aria-label="Folder"]')!, '/users/')
  const created = saved({ id: 'r9', name: 'List users', folder: 'users', url: 'http://localhost:3000/users' })
  fake.routes[`POST ${REQUESTS}`] = created
  fake.routes[REQUESTS] = { worktree: [], project: [HEALTH, created] }
  fireEvent.keyDown(name, { key: 'Enter' })
  await waitFor(() => expect(dialog()).toBeNull())
  expect(fake.calls).toContainEqual({ method: 'POST', path: REQUESTS, body: expect.objectContaining({ name: 'List users', folder: 'users', scope: 'project', url: 'http://localhost:3000/users' }) })
  await waitFor(() => expect(rows()).toEqual(['Project', 'GETHealth', 'users', 'GETList users']))
  expect(document.querySelector('.api-meta .g-badge')).toBeNull()
})

test('an edited saved request is marked, and ⌘S saves it straight back', async () => {
  const fake = await open()
  fireEvent.click(rowButton('Health'))
  type(url(), 'http://localhost:3000/health/deep')
  expect(document.querySelector('.api-meta .g-badge')!.textContent).toBe('Unsaved changes')
  expect(rowButton('Health').querySelector('.api-dirty')).toBeTruthy()
  const updated = { ...HEALTH, url: 'http://localhost:3000/health/deep' }
  fake.routes[`PUT ${REQUESTS}/r1`] = updated
  fake.routes[REQUESTS] = { worktree: [MINE], project: [LOGIN, updated] }
  fireEvent.keyDown(url(), { key: 's', metaKey: true })
  await waitFor(() => expect(document.querySelector('.api-meta .g-badge')).toBeNull())
  expect(fake.calls).toContainEqual({ method: 'PUT', path: `${REQUESTS}/r1`, body: expect.objectContaining({ name: 'Health', scope: 'project', url: 'http://localhost:3000/health/deep' }) })
  expect(dialog()).toBeNull()
})

test('edits and responses are still there after leaving the tool', async () => {
  const fake = await open()
  fake.routes[SEND] = () => ok({ n: 1 })
  fireEvent.click(rowButton('Health'))
  type(url(), 'http://localhost:3000/kept')
  fireEvent.click(document.querySelector('.api-bar .g-button[data-variant="filled"]')!)
  await waitFor(() => expect(document.querySelector('.api-status .g-badge')?.textContent).toBe('200 OK'))
  fireEvent.click(screen.getByTitle('Agent'))
  await waitFor(() => expect(document.querySelector('.api')).toBeNull())
  fireEvent.click(document.querySelector<HTMLButtonElement>('.tool[title="API"]')!)
  await waitFor(() => expect(url().value).toBe('http://localhost:3000/kept'))
  expect(document.querySelector('.api-status .g-badge')!.textContent).toBe('200 OK')
})

test('Variables lists the project’s variables, never a secret’s value, and saves a new one', async () => {
  const fake = mount()
  fake.routes['/v1/projects/p1/api/variables'] = [
    { id: 'v1', name: 'BASE', kind: 'value', value: 'http://localhost:3000', hasValue: true, enabled: true, updatedAt: 1 },
    { id: 'v2', name: 'TOKEN', kind: 'secret', value: '', hasValue: true, enabled: true, updatedAt: 1 },
  ] satisfies ApiVariable[]
  await open(fake)
  fireEvent.click(screen.getByText('Variables'))
  await waitFor(() => expect(document.querySelectorAll('.api-variable')).toHaveLength(2))
  const values = [...document.querySelectorAll<HTMLInputElement>('.api-variable input[aria-label="Value"]')]
  expect(values.map((v) => [v.value, v.type, v.placeholder])).toEqual([['http://localhost:3000', 'text', 'http://localhost:3000'], ['', 'password', 'Saved. Leave blank to keep it.']])
  expect([...document.querySelectorAll('.api-builtins dt')].map((d) => d.textContent)).toEqual(['{{worktree}}', '{{branch}}'])

  fireEvent.click(screen.getByText('Add variable'))
  const last = [...document.querySelectorAll<HTMLElement>('.api-variable')].at(-1)!
  type(last.querySelector<HTMLInputElement>('input[aria-label="Name"]')!, 'SESSION')
  fireEvent.change(last.querySelector<HTMLSelectElement>('select[aria-label="Kind"]')!, { target: { value: 'command' } })
  type(last.querySelector<HTMLInputElement>('input[aria-label="Value"]')!, 'op read op://x')
  fake.routes['POST /v1/projects/p1/api/variables'] = { id: 'v3', name: 'SESSION', kind: 'command', value: 'op read op://x', hasValue: true, enabled: true, updatedAt: 2 }
  fireEvent.click([...last.querySelectorAll<HTMLButtonElement>('.g-button')].find((b) => b.textContent === 'Save')!)
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: '/v1/projects/p1/api/variables', body: { name: 'SESSION', kind: 'command', value: 'op read op://x', enabled: true } }))
})

test('deleting a request asks twice', async () => {
  const fake = await open()
  const row = rowButton('Scratch').closest('.api-row')!
  const remove = row.querySelector<HTMLButtonElement>('.api-row-actions .g-button')!
  fireEvent.click(remove)
  expect(fake.calls.some((c) => c.method === 'DELETE')).toBe(false)
  expect(remove.textContent).toBe('Delete?')
  fake.routes[REQUESTS] = { worktree: [], project: [LOGIN, HEALTH] }
  fireEvent.click(remove)
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'DELETE', path: `${REQUESTS}/r3` }))
  await waitFor(() => expect(rows()).not.toContain('DELScratch'))
})

test('⌘⇧H opens the API tool', async () => {
  mount({ app: true })
  await waitFor(() => expect(wtRow()).toBeTruthy())
  fireEvent.click(wtRow()!)
  expect(document.querySelector('.api')).toBeNull()
  fireEvent.keyDown(window, { key: 'h', metaKey: true, shiftKey: true })
  await waitFor(() => expect(document.querySelector('.api')).toBeTruthy())
})
