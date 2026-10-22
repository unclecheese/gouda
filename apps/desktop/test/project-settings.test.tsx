import { cleanup, fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Project, ProjectRemotes } from '@gouda/protocol/domain.ts'
import { ApiError } from '@gouda/ui/errors.ts'
import { StaticServiceProvider } from '../src/api/service.tsx'
import { AppProvider } from '../src/state/app.tsx'
import { ProjectBadge } from '../src/shell/ProjectBadge.tsx'
import type { App } from '../src/state/app.tsx'
import { offerParentRemote } from '../src/state/projects.ts'
import { ProjectSettingsDialog } from '../src/views/ProjectSettingsDialog.tsx'
import { fakeApi } from './fake-api.ts'

beforeEach(() => globalThis.localStorage?.clear?.())
afterEach(cleanup)

const project = (extra: Partial<Project> = {}): Project => ({
  id: 'p1', name: 'Runn CLI', slug: 'runn-cli', repoPath: '/code/runn-cli', colour: '#4fc3f7', label: null, iconPath: null, iconBackground: false,
  githubRepo: null, baseRemote: 'origin', defaultBranch: 'main', postCreateCommand: null, testPatterns: null, order: 0, createdAt: 0, ...extra,
})

function mount(ui: () => any, routes: Record<string, unknown> = {}) {
  const fake = fakeApi({ '/v1/projects': [], '/v1/worktrees': [], '/v1/git/status': {}, '/v1/github/prs': {}, '/v1/sessions': [], '/v1/projects/p1/remotes': { base: 'origin', remotes: [] }, ...routes })
  render(() => (
    <StaticServiceProvider client={fake.api}>
      <AppProvider api={fake.api}>{ui()}</AppProvider>
    </StaticServiceProvider>
  ))
  return fake
}

test('a colour tile shows the label, or initials when there is none', async () => {
  mount(() => (
    <>
      <ProjectBadge project={project()} size={32} />
      <ProjectBadge project={project({ id: 'p2', label: 'GD' })} size={32} />
    </>
  ))
  expect(screen.getByText('RC')).toBeTruthy()
  expect(screen.getByText('GD')).toBeTruthy()
})

test('an icon tile shows the icon', async () => {
  mount(() => <ProjectBadge project={project({ id: 'p3', iconPath: 'public/icon.png' })} size={32} />, {
    '/v1/projects/p3/icon': { dataUrl: 'data:image/png;base64,AAAA' },
  })
  await waitFor(() => expect(document.querySelector('img.project-badge')?.getAttribute('src')).toBe('data:image/png;base64,AAAA'))
})

test('settings offer a found icon, and save a colour and label', async () => {
  const fake = mount(() => <ProjectSettingsDialog project={project()} onClose={() => {}} />, {
    '/v1/projects/p1/icon-suggestion': { path: 'public/favicon.png' },
  })
  fireEvent.click(screen.getByText('icon'))
  fireEvent.click(await screen.findByText('use it'))
  expect((screen.getByPlaceholderText('public/apple-touch-icon.png') as HTMLInputElement).value).toBe('public/favicon.png')

  fireEvent.click(screen.getByText('colour + label'))
  fireEvent.click(screen.getByLabelText('Colour #7ee787'))
  fireEvent.input(screen.getByPlaceholderText('RC'), { target: { value: 'CLI' } })
  fireEvent.click(screen.getByText('save'))
  await waitFor(() => expect(fake.calls).toContainEqual({
    method: 'PATCH',
    path: '/v1/projects/p1',
    body: { name: 'Runn CLI', postCreateCommand: '', colour: '#7ee787', label: 'CLI', iconPath: null, iconBackground: false, testPatterns: [''] },
  }))
})

test('an icon can be given a background colour', async () => {
  const fake = mount(() => <ProjectSettingsDialog project={project({ iconPath: 'mark.svg' })} onClose={() => {}} />, {
    '/v1/projects/p1/icon-suggestion': { path: 'mark.svg' },
    '/v1/projects/p1/icon': { dataUrl: 'data:image/svg+xml;base64,AAAA' },
  })
  expect(screen.getByLabelText('No background').hasAttribute('data-active')).toBe(true)
  fireEvent.click(screen.getByLabelText('Colour #7ee787'))
  await waitFor(() => expect(document.querySelector<HTMLElement>('span.project-badge')?.style.background).toBe('rgb(126, 231, 135)'))
  fireEvent.click(screen.getByText('save'))
  await waitFor(() => expect(fake.calls).toContainEqual(expect.objectContaining({
    method: 'PATCH',
    body: expect.objectContaining({ iconPath: 'mark.svg', iconBackground: true, colour: '#7ee787' }),
  })))
})

test('settings are split into pages, and a refused save goes back to the page that refused', async () => {
  const closed = vi.fn()
  const fake = mount(() => (
    <ProjectSettingsDialog
      project={project()}
      page="database"
      onClose={closed}
      database={(register) => {
        register(async () => false)
        return <p>Database settings</p>
      }}
    />
  ), { '/v1/projects/p1/icon-suggestion': { path: null } })
  const pages = within(screen.getByRole('navigation', { name: 'Project settings pages' }))
  expect(pages.getAllByRole('button').map((button) => button.textContent)).toEqual(['General', 'Worktrees', 'Remotes', 'Diffs', 'Database'])
  expect(screen.getByRole('region', { name: 'Database' }).textContent).toContain('Database settings')

  fireEvent.click(pages.getByRole('button', { name: 'Worktrees' }))
  expect(screen.getByText('Database settings').closest('[hidden]')).toBeTruthy()
  fireEvent.input(screen.getByPlaceholderText('pnpm install'), { target: { value: 'pnpm i' } })
  fireEvent.click(screen.getByText('save'))

  await waitFor(() => expect(fake.calls).toContainEqual(expect.objectContaining({ method: 'PATCH', path: '/v1/projects/p1', body: expect.objectContaining({ postCreateCommand: 'pnpm i' }) })))
  await waitFor(() => expect(pages.getByRole('button', { name: 'Database' }).getAttribute('aria-current')).toBe('page'))
  expect(screen.getByText('Database settings').closest('[hidden]')).toBeNull()
  expect(closed).not.toHaveBeenCalled()
})

const forkRemotes: ProjectRemotes = {
  base: 'origin',
  remotes: [
    { name: 'origin', url: 'https://***@github.com/me/runn-cli.git', githubRepo: 'me/runn-cli' },
    { name: 'upstream', url: 'git@github.com:runn/runn-cli.git', githubRepo: 'runn/runn-cli' },
  ],
}

const settings = (routes: Record<string, unknown> = {}) => {
  const fake = mount(() => <ProjectSettingsDialog project={project()} onClose={() => {}} />, {
    '/v1/projects/p1/icon-suggestion': { path: null },
    '/v1/projects/p1/remotes': forkRemotes,
    'POST /v1/projects/p1/remotes/refresh': forkRemotes,
    ...routes,
  })
  fireEvent.click(within(screen.getByRole('navigation', { name: 'Project settings pages' })).getByRole('button', { name: 'Remotes' }))
  return fake
}

const rowOf = (name: string) => screen.getByText(name, { selector: '.project-remote-name' }).closest('.project-remote') as HTMLElement

test('the Remotes section lists each remote with its masked URL and GitHub repo, and marks where pull requests go', async () => {
  settings()
  await screen.findByText('upstream')
  const origin = rowOf('origin')
  expect(origin.textContent).toContain('https://***@github.com/me/runn-cli.git')
  expect(origin.textContent).toContain('me/runn-cli')
  expect(origin.textContent).toContain('Pull requests')
  expect(origin.textContent).not.toContain('Use for pull requests')
  expect(origin.textContent).not.toContain('Remove')
  const upstream = rowOf('upstream')
  expect(upstream.textContent).toContain('runn/runn-cli')
  expect(upstream.textContent).toContain('Use for pull requests')
})

test('Use for pull requests makes a remote the base remote', async () => {
  const fake = settings()
  await screen.findByText('upstream')
  fake.routes['/v1/projects/p1/remotes'] = { ...forkRemotes, base: 'upstream' }

  fireEvent.click(screen.getByText('Use for pull requests'))

  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'PATCH', path: '/v1/projects/p1', body: { baseRemote: 'upstream' } }))
  await waitFor(() => expect(rowOf('upstream').textContent).toContain('Pull requests'))
  expect(rowOf('origin').textContent).toContain('Use for pull requests')
})

test('the Remotes section offers origin’s parent for pull requests, and using it moves the base there', async () => {
  const fake = settings({ '/v1/projects/p1/parent-remote': { remote: 'upstream' } })
  const offer = await screen.findByText("upstream looks like origin's parent. Use it for pull requests?")
  fake.routes['/v1/projects/p1/remotes'] = { ...forkRemotes, base: 'upstream' }
  fake.routes['/v1/projects/p1/parent-remote'] = { remote: null }

  fireEvent.click(within(offer.closest('.project-remote-parent') as HTMLElement).getByText('Use upstream'))

  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'PATCH', path: '/v1/projects/p1', body: { baseRemote: 'upstream' } }))
  await waitFor(() => expect(rowOf('upstream').textContent).toContain('Pull requests'))
  expect(screen.queryByText(/looks like origin's parent/)).toBeNull()
})

test('a remote is added by name and URL', async () => {
  const added: ProjectRemotes = { ...forkRemotes, remotes: [...forkRemotes.remotes, { name: 'jane', url: 'git@github.com:jane/runn-cli.git', githubRepo: 'jane/runn-cli' }] }
  const fake = settings({ 'POST /v1/projects/p1/remotes': added })
  await screen.findByText('upstream')

  fireEvent.click(screen.getByText('Add remote'))
  fireEvent.input(screen.getByLabelText('Remote name'), { target: { value: 'jane' } })
  fireEvent.input(screen.getByLabelText('Remote URL'), { target: { value: 'git@github.com:jane/runn-cli.git' } })
  fireEvent.click(screen.getByText('add'))

  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: '/v1/projects/p1/remotes', body: { name: 'jane', url: 'git@github.com:jane/runn-cli.git' } }))
  expect(await screen.findByText('jane')).toBeTruthy()
  expect(screen.queryByLabelText('Remote name')).toBeNull()
})

test('a refused remote says why and keeps what was typed', async () => {
  const refusal = new ApiError(400, 'bad_remote_url', 'Remote URLs start with https://, ssh:// or git://, look like user@host:path, or are absolute paths.')
  settings({ 'POST /v1/projects/p1/remotes': refusal })
  await screen.findByText('upstream')

  fireEvent.click(screen.getByText('Add remote'))
  fireEvent.input(screen.getByLabelText('Remote name'), { target: { value: 'evil' } })
  fireEvent.input(screen.getByLabelText('Remote URL'), { target: { value: 'ext::sh -c x' } })
  fireEvent.click(screen.getByText('add'))

  expect(await screen.findByText(/Remote URLs start with https/)).toBeTruthy()
  expect((screen.getByLabelText('Remote URL') as HTMLInputElement).value).toBe('ext::sh -c x')
})

test('Remove is armed first, and removes on the second press', async () => {
  const fake = settings({ 'DELETE /v1/projects/p1/remotes/upstream': { base: 'origin', remotes: [forkRemotes.remotes[0]] } })
  await screen.findByText('upstream')

  fireEvent.click(screen.getByText('Remove'))
  expect(fake.calls.some((c) => c.method === 'DELETE')).toBe(false)
  fireEvent.click(screen.getByText('Remove upstream?'))

  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'DELETE', path: '/v1/projects/p1/remotes/upstream' }))
  await waitFor(() => expect(screen.queryByText('upstream')).toBeNull())
})

test('the section reads the remotes again when they change', async () => {
  const fake = settings()
  await screen.findByText('upstream')
  fake.routes['/v1/projects/p1/remotes'] = { base: 'origin', remotes: [forkRemotes.remotes[0]] }

  fake.emit('git:remotes', { projectId: 'p1' })

  await waitFor(() => expect(screen.queryByText('upstream')).toBeNull())
})

test('the Diffs page shows the default test patterns until the project names its own, and a pattern it can’t read stays on the page', async () => {
  const closed = vi.fn()
  const fake = mount(() => <ProjectSettingsDialog project={project()} page="diffs" onClose={closed} />, {
    '/v1/projects/p1/icon-suggestion': { path: null },
    'PATCH /v1/projects/p1': new ApiError(400, 'invalid_test_patterns', "/(qa/ isn't a pattern Gouda can read."),
  })
  const page = screen.getByRole('region', { name: 'Diffs' })
  const field = within(page).getByLabelText(/^Test files/) as HTMLTextAreaElement
  expect(field.value).toBe('')
  expect(field.placeholder.split('\n')).toContain('*.test.*')

  fireEvent.input(field, { target: { value: '*.check.ts\n/(qa/' } })
  fireEvent.click(screen.getByText('save'))

  expect(await within(page).findByText("/(qa/ isn't a pattern Gouda can read.")).toBeTruthy()
  expect(fake.calls).toContainEqual(expect.objectContaining({ method: 'PATCH', body: expect.objectContaining({ testPatterns: ['*.check.ts', '/(qa/'] }) }))
  expect(screen.getByRole('region', { name: 'Diffs' })).toBe(page)
  expect(closed).not.toHaveBeenCalled()
})

test('a new project whose origin is a fork asks once whether to use the parent for pull requests', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
  const fake = fakeApi({ '/v1/projects/p1/parent-remote': { remote: 'upstream' } })

  await offerParentRemote({ api: fake.api } as unknown as App, project())

  expect(confirm).toHaveBeenCalledWith(expect.stringContaining("upstream looks like origin's parent. Use it for pull requests?"))
  expect(fake.calls).toContainEqual({ method: 'PATCH', path: '/v1/projects/p1', body: { baseRemote: 'upstream' } })
  confirm.mockRestore()
})

test('declining the parent leaves the base remote alone, and nothing is asked without one', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
  const fake = fakeApi({ '/v1/projects/p1/parent-remote': { remote: 'upstream' } })
  await offerParentRemote({ api: fake.api } as unknown as App, project())
  expect(fake.calls.some((c) => c.method === 'PATCH')).toBe(false)

  confirm.mockClear()
  fake.routes['/v1/projects/p1/parent-remote'] = { remote: null }
  await offerParentRemote({ api: fake.api } as unknown as App, project())
  expect(confirm).not.toHaveBeenCalled()
  confirm.mockRestore()
})
