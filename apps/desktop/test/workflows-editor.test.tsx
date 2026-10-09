import { cleanup, fireEvent, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { LoadedWorkflow, WorkflowCheck, WorkflowDef, WorkflowListing, WorkflowSource } from '@gouda/plugin-workflows/contract.ts'
import { forgetRuns } from '@gouda/plugin-workflows/client/view-state.ts'
import { ApiError } from '@gouda/ui/errors.ts'
import { codeEditor } from '@gouda/ui/code-editor/testing.ts'
import { mountShell } from './editor-support.tsx'

beforeEach(() => {
  globalThis.localStorage?.clear?.()
  forgetRuns()
})
afterEach(cleanup)

const F = '/v1/worktrees/w1/workflow-files'

const toml = (name: string, extra = '') => `format_version = 1\nname = "${name}"\n${extra}\n[[steps]]\nid = "ask"\n`
const def = (name: string): WorkflowDef => ({ formatVersion: 1, name, steps: [{ id: 'ask', name: 'ask', kind: 'agent' }] })
const source = (layer: 'repo' | 'user', file: string, text: string, extra: Partial<WorkflowSource> = {}): WorkflowSource => ({
  id: `${layer}:${file}`,
  layer,
  file,
  path: layer === 'repo' ? `/code/alpha/.gouda/workflows/${file}.toml` : `/home/me/.gouda/workflows/${file}.toml`,
  text,
  hash: `hash of ${text}`,
  definition: def(/name = "(.*)"/.exec(text)?.[1] ?? file),
  problems: [],
  ...extra,
})

const REVIEW = toml('Review a PR', '# Reads it first.')
const review = source('repo', 'review', REVIEW)

/**
 * The validate route as the editor sees it: text with `[[steps]` doesn't parse, text mentioning
 * `nowhere` has a problem, and anything else is fine, written back as `# formatted` plus its text.
 */
function check({ text }: { text: string }): WorkflowCheck {
  if (text.includes('[[steps]\n')) return { definition: null, problems: ['Invalid TOML at line 4'], toml: null }
  const definition = def(/name = "(.*)"/.exec(text)?.[1] ?? 'review')
  return { definition, problems: text.includes('nowhere') ? ["step 'ask' waits on unknown step 'nowhere'"] : [], toml: `# formatted\n${text}` }
}

const loaded = (file: string, name: string, layer: 'repo' | 'user' = 'repo'): LoadedWorkflow => ({ id: `${layer}:${file}`, layer, file, ...def(name) })

const listing: WorkflowListing = {
  workflows: [loaded('review', 'Review a PR')],
  errors: [{ id: 'repo:loop', layer: 'repo', file: 'loop', message: 'Invalid TOML at line 2' }],
}

const routes = (extra: Record<string, unknown> = {}) => ({
  '/v1/worktrees/w1/workflows': listing,
  '/v1/workflow-runs?limit=10': [],
  '/v1/workflow-runs/worktrees': [],
  '/v1/workflows/catalog': { kinds: [] },
  [`${F}/repo/review`]: review,
  [`POST ${F}/repo/review/validate`]: check,
  ...extra,
})

const openSection = async () => {
  const button = (await screen.findAllByTitle('Flows')).find((el) => el.classList.contains('section-item'))!
  fireEvent.click(button)
}
const sectionRow = (name: string) => screen.getAllByRole('listitem').find((row) => row.textContent?.includes(name))!

/** Mounts the shell and opens `name` from the Workflows section's Edit. */
async function editFromSection(name: string, extra: Record<string, unknown> = {}) {
  const fake = mountShell(routes(extra))
  await openSection()
  fireEvent.click(within(await waitFor(() => sectionRow(name))).getByRole('button', { name: 'Edit' }))
  await waitFor(() => codeEditor(document, 'Workflow TOML'))
  return fake
}

const code = () => codeEditor(document, 'Workflow TOML')
const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement
const problems = () => [...document.querySelectorAll('.workflow-editor-problem-list li')].map((item) => item.textContent)
const shownTool = () => document.querySelector('.tool[aria-pressed="true"]')?.getAttribute('title')
const puts = (calls: Array<{ method: string; path: string; body?: unknown }>) => calls.filter((call) => call.method === 'PUT').map((call) => call.body)

test('Edit opens the workflow’s TOML in the Workflows tool with its name, layer and path, even with no runs', async () => {
  await editFromSection('Review a PR')
  expect(code().text()).toBe(REVIEW)
  expect(shownTool()).toBe('Workflows')
  expect(document.querySelector('.workflow-editor-name')!.textContent).toBe('Review a PR')
  expect(document.querySelector('.workflow-editor-layer')!.textContent).toBe('repo')
  expect(document.querySelector('.workflow-editor-path')!.textContent).toBe('/code/alpha/.gouda/workflows/review.toml')
  expect(screen.getByText('No problems.')).toBeTruthy()
  expect(button('Save').disabled).toBe(true)

  fireEvent.click(button('Close editor'))
  await waitFor(() => expect(document.querySelector('.workflow-editor')).toBeNull())
  expect(shownTool()).toBe('Agent')
})

test('a workflow that can’t be read opens in the code view with its problems', async () => {
  const broken = 'format_version = 1\n[[steps]\n'
  await editFromSection('loop', { [`${F}/repo/loop`]: source('repo', 'loop', broken, { definition: null, problems: ['Invalid TOML at line 2'] }) })
  expect(code().text()).toBe(broken)
  expect(document.querySelector('.workflow-editor-name')!.textContent).toBe('loop')
  expect(problems()).toEqual(['Invalid TOML at line 2'])
})

test('edits are checked as they rest, Apply reads them into the definition, and Revert drops what isn’t applied', async () => {
  const fake = await editFromSection('Review a PR')
  code().setText(toml('Review a PR', 'after = ["nowhere"]'))
  await waitFor(() => expect(problems()).toEqual(["step 'ask' waits on unknown step 'nowhere'"]))
  expect(fake.calls.filter((call) => call.path === `${F}/repo/review/validate`).at(-1)!.body).toEqual({ text: toml('Review a PR', 'after = ["nowhere"]') })
  expect(button('Save').disabled).toBe(false)

  fireEvent.click(button('Revert'))
  expect(code().text()).toBe(REVIEW)
  await waitFor(() => expect(problems()).toEqual([]))
  expect(button('Revert').disabled).toBe(true)
  expect(button('Apply').disabled).toBe(true)

  code().setText(`${REVIEW}[[steps]\n`)
  fireEvent.click(button('Apply'))
  expect(await screen.findByText('This TOML doesn’t parse, so nothing was applied.')).toBeTruthy()
  expect(code().text()).toBe(`${REVIEW}[[steps]\n`)
  expect(problems()).toEqual(['Invalid TOML at line 4'])

  code().setText(toml('Review it twice'))
  fireEvent.click(button('Apply'))
  await waitFor(() => expect(document.querySelector('.workflow-editor-name')!.textContent).toBe('Review it twice'))
  expect(button('Apply').disabled).toBe(true)
  expect(button('Revert').disabled).toBe(true)
  expect(code().text()).toBe(toml('Review it twice'))

  fireEvent.click(button('Format'))
  await waitFor(() => expect(code().text()).toBe(`# formatted\n${toml('Review it twice')}`))
  fireEvent.click(button('Revert'))
  expect(code().text()).toBe(toml('Review it twice'))
})

test('Save writes the text against the file’s hash, and a workflow with problems asks first', async () => {
  const saved = (body: { text: string }) => source('repo', 'review', body.text)
  const fake = await editFromSection('Review a PR', { [`PUT ${F}/repo/review`]: saved })

  code().setText(toml('Review a PR', 'after = ["nowhere"]'))
  fireEvent.click(button('Save'))
  expect(await screen.findByText('This workflow has problems')).toBeTruthy()
  expect(puts(fake.calls)).toEqual([])
  fireEvent.click(button('Cancel'))
  expect(screen.queryByText('This workflow has problems')).toBeNull()

  fireEvent.click(button('Save'))
  fireEvent.click(await screen.findByRole('button', { name: 'Save anyway' }))
  await waitFor(() => expect(puts(fake.calls)).toEqual([{ baseHash: review.hash, text: toml('Review a PR', 'after = ["nowhere"]') }]))
  await waitFor(() => expect(button('Save').disabled).toBe(true))
  expect(screen.queryByText('This workflow has problems')).toBeNull()

  code().setText(toml('Review a PR'))
  fireEvent.click(button('Save'))
  await waitFor(() => expect(puts(fake.calls)).toHaveLength(2))
  expect(puts(fake.calls)[1]).toEqual({ baseHash: `hash of ${toml('Review a PR', 'after = ["nowhere"]')}`, text: toml('Review a PR') })
})

test('a save refused because the file changed shows the file, and either takes it or saves over it', async () => {
  const theirs = source('repo', 'review', toml('Theirs'))
  const save = (body: { baseHash: string; text: string }) => {
    if (body.baseHash !== theirs.hash) throw new ApiError(409, 'workflow_changed', 'This workflow’s file changed since you opened it.', { current: theirs })
    return source('repo', 'review', body.text)
  }
  const fake = await editFromSection('Review a PR', { [`PUT ${F}/repo/review`]: save })

  code().setText(toml('Mine'))
  fireEvent.click(button('Save'))
  expect(await screen.findByText('The file changed on disk')).toBeTruthy()
  fireEvent.click(button('Use the file'))
  expect(code().text()).toBe(toml('Theirs'))
  expect(screen.queryByText('The file changed on disk')).toBeNull()
  expect(button('Save').disabled).toBe(true)
  expect(document.querySelector('.workflow-editor-name')!.textContent).toBe('Theirs')

  code().setText(toml('Mine again'))
  fireEvent.click(button('Save'))
  await waitFor(() => expect(puts(fake.calls)).toHaveLength(2))
  await waitFor(() => expect(button('Save').disabled).toBe(true))
  expect(puts(fake.calls)[1]).toEqual({ baseHash: theirs.hash, text: toml('Mine again') })
})

test('a stale save over a file that has since changed again can save over it', async () => {
  const theirs = source('repo', 'review', toml('Theirs'))
  const save = (body: { baseHash: string; text: string }) => {
    if (body.baseHash !== theirs.hash) throw new ApiError(409, 'workflow_changed', 'Changed.', { current: theirs })
    return source('repo', 'review', body.text)
  }
  const fake = await editFromSection('Review a PR', { [`PUT ${F}/repo/review`]: save })
  code().setText(toml('Mine'))
  fireEvent.click(button('Save'))
  fireEvent.click(await screen.findByRole('button', { name: 'Save mine over it' }))
  await waitFor(() => expect(screen.queryByText('The file changed on disk')).toBeNull())
  expect(puts(fake.calls)).toEqual([{ baseHash: review.hash, text: toml('Mine') }, { baseHash: theirs.hash, text: toml('Mine') }])
  expect(code().text()).toBe(toml('Mine'))
})

test('New workflow… asks where it goes and what it’s called, then opens the new file', async () => {
  const tidy = source('user', 'tidy-up', toml('Tidy up'))
  const fake = mountShell(routes({ [`POST ${F}`]: tidy, [`${F}/user/tidy-up`]: tidy, [`POST ${F}/user/tidy-up/validate`]: check }))
  await openSection()
  fireEvent.click(await screen.findByRole('button', { name: 'New workflow…' }))
  const dialog = await screen.findByRole('dialog', { name: 'New workflow' })
  const create = within(dialog).getByRole('button', { name: 'Create' }) as HTMLButtonElement
  expect(create.disabled).toBe(true)
  expect((within(dialog).getByRole('radio', { name: 'This repo' }) as HTMLInputElement).checked).toBe(true)
  fireEvent.click(within(dialog).getByRole('radio', { name: 'My workflows' }))
  fireEvent.input(within(dialog).getByRole('textbox', { name: 'Name' }), { target: { value: ' Tidy up ' } })
  fireEvent.click(create)
  await waitFor(() => expect(code().text()).toBe(toml('Tidy up')))
  expect(fake.calls.find((call) => call.method === 'POST' && call.path === F)!.body).toEqual({ layer: 'user', name: 'Tidy up' })
  expect(screen.queryByRole('dialog', { name: 'New workflow' })).toBeNull()
  expect(document.querySelector('.workflow-editor-layer')!.textContent).toBe('personal')
})

test('a refused New workflow… says why and stays open', async () => {
  mountShell(routes({ [`POST ${F}`]: new ApiError(409, 'workflow_exists', 'There’s already a workflow file called review.toml there.') }))
  await openSection()
  fireEvent.click(await screen.findByRole('button', { name: 'New workflow…' }))
  const dialog = await screen.findByRole('dialog', { name: 'New workflow' })
  fireEvent.input(within(dialog).getByRole('textbox', { name: 'Name' }), { target: { value: 'Review' } })
  fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }))
  expect(await within(dialog).findByText('There’s already a workflow file called review.toml there.')).toBeTruthy()
})

test('Duplicate copies the file to the other layer and opens the copy, and Delete asks, then closes the editor', async () => {
  const copy = source('user', 'review', REVIEW)
  const fake = await editFromSection('Review a PR', {
    [`POST ${F}/repo/review/duplicate`]: copy,
    [`${F}/user/review`]: copy,
    [`POST ${F}/user/review/validate`]: check,
  })
  fireEvent.click(button('More actions'))
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Duplicate to my workflows' }))
  await waitFor(() => expect(document.querySelector('.workflow-editor-layer')!.textContent).toBe('personal'))
  expect(document.querySelector('.workflow-editor-path')!.textContent).toBe('/home/me/.gouda/workflows/review.toml')

  fireEvent.click(button('More actions'))
  expect(screen.getByRole('menuitem', { name: 'Duplicate to repo' })).toBeTruthy()
  fireEvent.click(screen.getByRole('menuitem', { name: 'Delete…' }))
  const dialog = await screen.findByRole('dialog', { name: 'Delete review.toml?' })
  fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
  expect(fake.calls.some((call) => call.method === 'DELETE')).toBe(false)

  fireEvent.click(button('More actions'))
  fireEvent.click(screen.getByRole('menuitem', { name: 'Delete…' }))
  fireEvent.click(within(await screen.findByRole('dialog', { name: 'Delete review.toml?' })).getByRole('button', { name: 'Delete' }))
  await waitFor(() => expect(document.querySelector('.workflow-editor')).toBeNull())
  expect(fake.calls.filter((call) => call.method === 'DELETE').map((call) => call.path)).toEqual([`${F}/user/review`])
})

test('a closed editor keeps its edits until the workflow opens again', async () => {
  const fake = await editFromSection('Review a PR')
  code().setText(toml('Unsaved'))
  fireEvent.click(button('Close editor'))
  await waitFor(() => expect(document.querySelector('.workflow-editor')).toBeNull())
  await openSection()
  fireEvent.click(within(await waitFor(() => sectionRow('Review a PR'))).getByRole('button', { name: 'Edit' }))
  await waitFor(() => expect(code().text()).toBe(toml('Unsaved')))
  expect(fake.calls.filter((call) => call.path === `${F}/repo/review`)).toHaveLength(1)
})

const palette = async () => {
  await waitFor(() => expect(document.querySelector('.main-title')).toBeTruthy())
  fireEvent.keyDown(window, { key: 'k', metaKey: true })
  return screen.findByRole('dialog', { name: 'Command palette' })
}
const input = () => screen.getByRole('combobox', { name: 'Command' })
const results = () => within(screen.getByRole('listbox', { name: 'Results' })).queryAllByRole('option')

test('the palette’s New workflow… opens the dialog, and Edit workflow… opens any file, one that can’t be read included', async () => {
  const loop = source('repo', 'loop', 'format_version = 1\n', { definition: null, problems: ['no [[steps]] declared'] })
  mountShell(routes({ [`${F}/repo/loop`]: loop, [`POST ${F}/repo/loop/validate`]: check }), { app: true })
  await palette()
  fireEvent.input(input(), { target: { value: 'new workflow' } })
  fireEvent.keyDown(input(), { key: 'Enter' })
  expect(await screen.findByRole('dialog', { name: 'New workflow' })).toBeTruthy()
  fireEvent.click(within(screen.getByRole('dialog', { name: 'New workflow' })).getByRole('button', { name: 'Cancel' }))

  await palette()
  fireEvent.input(input(), { target: { value: 'edit workflow' } })
  fireEvent.keyDown(input(), { key: 'Enter' })
  await waitFor(() => expect(results().map((row) => row.querySelector('.g-palette-title')!.textContent)).toEqual(['Review a PR', 'loop']))
  const broken = results()[1]!
  expect(broken.getAttribute('aria-disabled')).not.toBe('true')
  expect(broken.querySelector('.g-badge')!.textContent).toBe("Can't read")
  fireEvent.click(broken)
  await waitFor(() => expect(code().text()).toBe('format_version = 1\n'))
  expect(problems()).toEqual(['no [[steps]] declared'])
  expect(shownTool()).toBe('Workflows')
})
