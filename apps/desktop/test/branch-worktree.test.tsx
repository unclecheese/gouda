import { cleanup, fireEvent, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { mountShell } from './pr-support.tsx'

beforeEach(() => globalThis.localStorage?.clear?.())
afterEach(cleanup)

const row = (name: string) =>
  waitFor(() => {
    const found = [...document.querySelectorAll<HTMLElement>('.wt-row')].find((r) => r.querySelector('.wt-name')?.textContent === name)
    expect(found).toBeTruthy()
    return found!
  })

test('Branch on a worktree opens New worktree on its branch, named after it with the next free number', async () => {
  const fake = mountShell({
    '/v1/projects/p1/worktree-choices': { defaultBranch: 'main', branches: ['main', 'feature', 'lonely', 'feature-2'], freeWorktrees: [], freeBranches: [] },
    'POST /v1/projects/p1/worktrees': { id: 'made', projectId: 'p1', name: 'feature-3', branch: 'feature-3', path: '/code/feature-3', isPrimary: false, archivedAt: null, prNumber: null, provisioning: null, order: 2, createdAt: 0 },
  })
  fireEvent.contextMenu(await row('feature'))
  const menu = screen.getByRole('menu')
  expect(within(menu).getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Branch', 'Archive'])
  fireEvent.click(within(menu).getByRole('menuitem', { name: 'Branch' }))

  const dialog = await screen.findByRole('dialog', { name: 'New worktree' })
  const name = within(dialog).getByLabelText('Name') as HTMLInputElement
  await waitFor(() => expect(name.value).toBe('feature-3'))
  expect((within(dialog).getByLabelText(/^Branch/) as HTMLInputElement).value).toBe('feature-3')
  await waitFor(() => expect((within(dialog).getByLabelText(/^Base/) as HTMLSelectElement).value).toBe('feature'))
  expect(within(dialog).getByText('Starts from feature’s last commit. Changes it hasn’t committed stay there.')).toBeTruthy()

  fireEvent.click(within(dialog).getByRole('button', { name: 'create' }))
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: '/v1/projects/p1/worktrees', body: { kind: 'new', name: 'feature-3', branch: 'feature-3', base: 'feature' } }))
})

test('a name typed before the branches load is kept', async () => {
  let release!: (value: unknown) => void
  mountShell({
    '/v1/projects/p1/worktree-choices': new Promise((resolve) => (release = resolve)),
  })
  fireEvent.contextMenu(await row('lonely'))
  fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Branch' }))
  const name = within(await screen.findByRole('dialog', { name: 'New worktree' })).getByLabelText('Name') as HTMLInputElement
  expect(name.value).toBe('lonely-2')
  fireEvent.input(name, { target: { value: 'lonely-spike' } })
  release({ defaultBranch: 'main', branches: ['main', 'lonely', 'lonely-2'], freeWorktrees: [], freeBranches: [] })
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(name.value).toBe('lonely-spike')
})
