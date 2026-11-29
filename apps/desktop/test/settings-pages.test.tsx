import { cleanup, fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { McpServers } from '@gouda/plugin-agents/contract/mcp.ts'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import { StaticServiceProvider } from '../src/api/service.tsx'
import { App } from '../src/App.tsx'
import { fakeApi } from './fake-api.ts'

beforeEach(() => globalThis.localStorage?.clear?.())
afterEach(cleanup)

const project: Project = {
  id: 'p1', name: 'Alpha', slug: 'alpha', repoPath: '/code/alpha', colour: '#ff9357', label: null, iconPath: null, iconBackground: false, githubRepo: null, baseRemote: 'origin', defaultBranch: 'main', postCreateCommand: null, testPatterns: null, order: 0, createdAt: 0,
}
const main: Worktree = {
  id: 'w1', projectId: 'p1', name: 'main', branch: 'main', path: '/code/alpha', isPrimary: true, archivedAt: null, prNumber: null, provisioning: null, order: 0, createdAt: 0,
}
const header: Worktree = { ...main, id: 'w2', name: 'header', branch: 'header', path: '/code/alpha.worktrees/header', isPrimary: false, order: 1 }

const servers = (project: string[]): McpServers => ({
  gouda: { name: 'gouda', tools: ['worktree_context', 'notes_read'] },
  scopes: [
    { scope: 'user', file: '/Users/me/.claude.json', servers: [{ name: 'playwright', transport: 'stdio', status: 'enabled', command: 'npx @playwright/mcp@latest' }] },
    { scope: 'local', file: '/Users/me/.claude.json', servers: [{ name: 'old', transport: 'stdio', status: 'disabled', command: 'old-server' }] },
    { scope: 'project', file: '/code/alpha/.mcp.json', servers: project.map((name) => ({ name, transport: 'http' as const, status: 'enabled' as const, url: 'http://localhost:4000/mcp' })) },
  ],
})

async function mount() {
  const fake = fakeApi({
    '/v1/projects': [project], '/v1/worktrees': [main, header], '/v1/git/status': {}, '/v1/github/prs': {},
    '/v1/sessions': [], '/v1/github/account': { connected: false }, '/v1/docker/info': { available: false },
    '/v1/worktrees/w1/mcp-servers': servers(['api']),
    '/v1/worktrees/w2/mcp-servers': servers([]),
  })
  render(() => <StaticServiceProvider client={fake.api}><App /></StaticServiceProvider>)
  await screen.findByText('main', { selector: '.wt-name' })
  return fake
}

const openSettings = () => {
  fireEvent.keyDown(window, { key: ',', metaKey: true })
  return screen.findByRole('navigation', { name: 'Settings pages' })
}
const pageNamed = (name: string) => screen.findByRole('region', { name })

test('Settings opens on General, lists its pages by group, and opens again at the page last shown', async () => {
  await mount()
  const rail = await openSettings()
  expect(within(rail).getAllByRole('button').map((b) => b.textContent)).toEqual([
    'General', 'Notifications', 'Keyboard shortcuts', 'Claude', 'Global context', 'MCP servers', 'GitHub', 'Services', 'Worktrees', 'Docker',
  ])
  expect(within(rail).getByRole('button', { name: 'General' }).getAttribute('aria-current')).toBe('page')
  expect(await pageNamed('General')).toBeTruthy()

  fireEvent.click(within(rail).getByRole('button', { name: 'Worktrees' }))
  expect(await screen.findByLabelText(/^Create worktree command/)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'done' }))
  await waitFor(() => expect(screen.queryByRole('navigation', { name: 'Settings pages' })).toBeNull())

  await openSettings()
  expect(await pageNamed('Worktrees')).toBeTruthy()
})

test('Global context is a box whose text is saved for every session when it loses focus', async () => {
  const fake = await mount()
  fireEvent.click(within(await openSettings()).getByRole('button', { name: 'Global context' }))
  const box = (await screen.findByRole('textbox', { name: 'Global context' })) as HTMLTextAreaElement
  expect(box.value).toBe('')
  fireEvent.change(box, { target: { value: 'Write NZ English.' } })
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'PATCH', path: '/v1/settings', body: { globalContext: 'Write NZ English.' } }))
})

test('the palette opens Settings at Keyboard shortcuts', async () => {
  await mount()
  fireEvent.keyDown(window, { key: 'k', metaKey: true })
  const input = await screen.findByRole('combobox', { name: 'Command' })
  fireEvent.input(input, { target: { value: 'Keyboard shortcuts' } })
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(await pageNamed('Keyboard shortcuts')).toBeTruthy()
})

test('Keyboard shortcuts names each ⌘ shortcut by the command it runs, with its keys', async () => {
  await mount()
  fireEvent.click(within(await openSettings()).getByRole('button', { name: 'Keyboard shortcuts' }))
  const rows = [...(await screen.findByRole('region', { name: 'Shortcuts' })).querySelectorAll('.settings-row')]
  const read = rows.map((row) => [row.querySelector('.settings-row-name')!.textContent, row.querySelector('.g-kbd')!.textContent])
  expect(read).toContainEqual(['Go to Home', '⌘0'])
  expect(read).toContainEqual(['Jump to…', '⌘K'])
  expect(read).toContainEqual(['New session', '⌘T'])
  expect(read).toContainEqual(['Open settings', '⌘,'])
  expect(read).toContainEqual(['Open Context', '⌘⇧X'])
  expect(read).toContainEqual(['Find in files…', '⌘⇧F'])
  expect(read).toContainEqual(['Open API', '⌘⇧H'])
  expect(read).toContainEqual(['Switch to a project, top to bottom in the rail', '⌘1–⌘9'])
  expect(read).toHaveLength(13)
  expect(within(screen.getByRole('region', { name: 'In a session' })).getByText('Interrupt Claude')).toBeTruthy()
})

test("MCP servers shows Gouda's own and each scope's for the worktree on screen, and another worktree when picked", async () => {
  const fake = await mount()
  fireEvent.click(within(await openSettings()).getByRole('button', { name: 'MCP servers' }))
  const project = await screen.findByRole('region', { name: 'Project servers' })
  expect(within(project).getByText('api')).toBeTruthy()
  expect(within(screen.getByRole('region', { name: 'Gouda' })).getByText('worktree_context, notes_read')).toBeTruthy()
  const user = screen.getByRole('region', { name: 'User servers' })
  expect(within(user).getByText('playwright')).toBeTruthy()
  expect(within(user).getByText('npx @playwright/mcp@latest')).toBeTruthy()
  expect(within(screen.getByRole('region', { name: 'Local servers' })).getByText('off')).toBeTruthy()

  const picker = screen.getByLabelText('Worktree') as HTMLSelectElement
  expect(picker.value).toBe('w1')
  fireEvent.change(picker, { target: { value: 'w2' } })
  await waitFor(() => expect(within(screen.getByRole('region', { name: 'Project servers' })).getByText('None')).toBeTruthy())
  expect(fake.calls).toContainEqual({ method: 'GET', path: '/v1/worktrees/w2/mcp-servers' })
})
