import { cleanup, fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { Project } from '@gouda/protocol/domain.ts'
import { StaticServiceProvider } from '../src/api/service.tsx'
import { AppProvider } from '../src/state/app.tsx'
import { ProjectBadge } from '../src/shell/ProjectBadge.tsx'
import { ProjectSettingsDialog } from '../src/views/ProjectSettingsDialog.tsx'
import { fakeApi } from './fake-api.ts'

beforeEach(() => globalThis.localStorage?.clear?.())
afterEach(cleanup)

const project = (extra: Partial<Project> = {}): Project => ({
  id: 'p1', name: 'Runn CLI', slug: 'runn-cli', repoPath: '/code/runn-cli', colour: '#4fc3f7', label: null, iconPath: null, iconBackground: false,
  githubRepo: null, defaultBranch: 'main', postCreateCommand: null, order: 0, createdAt: 0, ...extra,
})

function mount(ui: () => any, routes: Record<string, unknown> = {}) {
  const fake = fakeApi({ '/v1/projects': [], '/v1/worktrees': [], '/v1/git/status': {}, '/v1/github/prs': {}, '/v1/sessions': [], ...routes })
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
    body: { name: 'Runn CLI', postCreateCommand: '', colour: '#7ee787', label: 'CLI', iconPath: null, iconBackground: false },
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
