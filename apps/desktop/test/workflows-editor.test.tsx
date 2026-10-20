import { cleanup, fireEvent, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { LoadedWorkflow, WorkflowCheck, WorkflowDef, WorkflowListing, WorkflowSource } from '@gouda/plugin-workflows/contract.ts'
import { forgetRuns } from '@gouda/plugin-workflows/client/view-state.ts'
import { ApiError } from '@gouda/ui/errors.ts'
import { codeEditor } from '@gouda/ui/code-editor/testing.ts'
import { mountShell } from './editor-support.tsx'

beforeEach(() => {
  globalThis.localStorage?.clear?.()
  forgetRuns()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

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

/** A definition as the TOML writer would put it, near enough for the editor: its name and step ids. */
const written = (definition: WorkflowDef) => `format_version = 1\nname = "${definition.name}"\n${definition.steps.map((step) => `\n[[steps]]\nid = "${step.id}"\n`).join('')}`

/**
 * The validate route as the editor sees it: text with `[[steps]` doesn't parse, text mentioning
 * `nowhere` has a problem, and anything else is fine, written back as `# formatted` plus its text.
 * A definition is written as `written` writes it.
 */
function check(body: { text?: string; definition?: WorkflowDef }): WorkflowCheck {
  if (body.definition) return { definition: body.definition, problems: [], toml: written(body.definition) }
  const text = body.text!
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
  [`${F}/repo/review/draft`]: null,
  [`POST ${F}/repo/review/validate`]: check,
  [`${F}/repo/loop/draft`]: null,
  [`${F}/user/review/draft`]: null,
  [`${F}/user/tidy-up/draft`]: null,
  ...extra,
})

const openSection = async () => {
  const button = (await screen.findAllByTitle('Flows')).find((el) => el.classList.contains('section-item'))!
  fireEvent.click(button)
}
const sectionRow = (name: string) => screen.getAllByRole('listitem').find((row) => row.textContent?.includes(name))!

const tab = (name: string) => screen.getByRole('tab', { name })

/** Mounts the shell and opens `name` from the Workflows section's Edit, in the Code view. */
async function editFromSection(name: string, extra: Record<string, unknown> = {}) {
  const fake = mountShell(routes(extra))
  await openSection()
  fireEvent.click(within(await waitFor(() => sectionRow(name))).getByRole('button', { name: 'Edit' }))
  await waitFor(() => expect(document.querySelector('.workflow-editor-path')).toBeTruthy())
  fireEvent.click(tab('Code'))
  await waitFor(() => codeEditor(document, 'Workflow TOML'))
  return fake
}

const code = () => codeEditor(document, 'Workflow TOML')
const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement
const problems = () => [...document.querySelectorAll('.workflow-editor-problem-list li')].map((item) => item.textContent)
const shownTool = () => document.querySelector('.tool[aria-pressed="true"]')?.getAttribute('title')
const puts = (calls: Array<{ method: string; path: string; body?: unknown }>) => calls.filter((call) => call.method === 'PUT').map((call) => call.body)

test('Edit opens the workflow in the Workflows tool with its name, layer and path, in the Outline, even with no runs', async () => {
  mountShell(routes())
  await openSection()
  fireEvent.click(within(await waitFor(() => sectionRow('Review a PR'))).getByRole('button', { name: 'Edit' }))
  await waitFor(() => expect(tab('Outline').getAttribute('aria-selected')).toBe('true'))
  expect(screen.getByRole('listbox', { name: 'Steps' })).toBeTruthy()
  fireEvent.click(tab('Code'))
  await waitFor(() => expect(code().text()).toBe(REVIEW))
  expect(document.querySelector('.workflow-editor')).toBeTruthy()
  expect(document.querySelector('.workflow-editor-name')!.textContent).toBe('Review a PR')
  expect(document.querySelector('.workflow-editor-layer')!.textContent).toBe('repo')
  expect(document.querySelector('.workflow-editor-path')!.textContent).toBe('/code/alpha/.gouda/workflows/review.toml')
  expect(screen.getByText('No problems.')).toBeTruthy()
  expect(button('Save').disabled).toBe(true)

  fireEvent.click(button('Close editor'))
  await waitFor(() => expect(document.querySelector('.workflow-editor')).toBeNull())
  expect(shownTool()).toBe('Agent')
})

test('a workflow that can’t be read opens in the code view with its problems, and the Outline and Graph send you back to it', async () => {
  const broken = 'format_version = 1\n[[steps]\n'
  await editFromSection('loop', { [`${F}/repo/loop`]: source('repo', 'loop', broken, { definition: null, problems: ['Invalid TOML at line 2'] }) })
  expect(code().text()).toBe(broken)
  expect(document.querySelector('.workflow-editor-name')!.textContent).toBe('loop')
  expect(problems()).toEqual(['Invalid TOML at line 2'])
  for (const view of ['Outline', 'Graph']) {
    fireEvent.click(tab(view))
    expect(screen.getByText('This workflow can’t be read')).toBeTruthy()
    expect(problems()).toEqual(['Invalid TOML at line 2'])
    fireEvent.click(button('Open the Code view'))
    await waitFor(() => expect(code().text()).toBe(broken))
    expect(tab('Code').getAttribute('aria-selected')).toBe('true')
  }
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

const draftPath = `${F}/repo/review/draft`
const draftPuts = (calls: Array<{ method: string; path: string; body?: unknown }>) => calls.filter((call) => call.method === 'PUT' && call.path === draftPath).map((call) => call.body)
const draftDeletes = (calls: Array<{ method: string; path: string }>) => calls.filter((call) => call.method === 'DELETE' && call.path === draftPath)
const badge = () => document.querySelector('.workflow-editor-head .g-badge')?.textContent ?? null
const name = () => document.querySelector('.workflow-editor-name')!.textContent

test('edits rest into a draft, which reopening restores as unsaved changes until Discard draft drops it', async () => {
  const fake = await editFromSection('Review a PR')
  expect(badge()).toBeNull()
  code().setText(toml('Unsaved'))
  expect(badge()).toBe('Unsaved changes')
  const kept = { baseHash: review.hash, base: review.definition, text: toml('Unsaved'), applied: REVIEW, definition: review.definition }
  await waitFor(() => expect(draftPuts(fake.calls)).toEqual([kept]), { timeout: 2000 })
  cleanup()

  const again = await editFromSection('Review a PR', { [draftPath]: { ...kept, updatedAt: 1 } })
  await waitFor(() => expect(code().text()).toBe(toml('Unsaved')))
  expect(badge()).toBe('Unsaved changes')
  expect(button('Save').disabled).toBe(false)
  expect(screen.queryByText('The file changed on disk')).toBeNull()

  fireEvent.click(button('More actions'))
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Discard draft' }))
  await waitFor(() => expect(code().text()).toBe(REVIEW))
  expect(badge()).toBeNull()
  await waitFor(() => expect(draftDeletes(again.calls)).toHaveLength(1))
})

test('a save refused because the file changed offers Keep theirs, which takes the file and drops the draft', async () => {
  const theirs = source('repo', 'review', toml('Theirs'))
  const save = (body: { baseHash: string; text: string }) => {
    if (body.baseHash !== theirs.hash) throw new ApiError(409, 'workflow_changed', 'This workflow’s file changed since you opened it.', { current: theirs })
    return source('repo', 'review', body.text)
  }
  const fake = await editFromSection('Review a PR', { [`PUT ${F}/repo/review`]: save })

  code().setText(toml('Mine'))
  fireEvent.click(button('Save'))
  expect(await screen.findByText('The file changed on disk')).toBeTruthy()
  expect(button('Save').disabled).toBe(true)
  await waitFor(() => expect(draftPuts(fake.calls).at(-1)).toMatchObject({ baseHash: review.hash, text: toml('Mine') }))

  fireEvent.click(button('Keep theirs'))
  await waitFor(() => expect(code().text()).toBe(toml('Theirs')))
  expect(screen.queryByText('The file changed on disk')).toBeNull()
  expect(button('Save').disabled).toBe(true)
  expect(name()).toBe('Theirs')
  await waitFor(() => expect(draftDeletes(fake.calls)).toHaveLength(1))

  code().setText(toml('Mine again'))
  fireEvent.click(button('Save'))
  await waitFor(() => expect(puts(fake.calls).filter((body) => (body as { text: string }).text === toml('Mine again'))).toEqual([{ baseHash: theirs.hash, text: toml('Mine again') }]))
  await waitFor(() => expect(button('Save').disabled).toBe(true))
})

test('a draft made against an older file opens with Keep mine, which folds it onto the file by step and saves', async () => {
  const theirsDef: WorkflowDef = { formatVersion: 1, name: 'Review a PR', steps: [{ id: 'ask', name: 'ask', kind: 'agent' }, { id: 'lint', name: 'lint', kind: 'agent' }] }
  const theirs = source('repo', 'review', written(theirsDef), { definition: theirsDef })
  const MINE = toml('Mine')
  const draft = { baseHash: 'hash of an older file', base: def('Review a PR'), definition: def('Review a PR'), text: MINE, applied: REVIEW, updatedAt: 1 }
  const save = (body: { baseHash: string; text: string }) => {
    if (body.baseHash !== theirs.hash) throw new ApiError(409, 'workflow_changed', 'Changed.', { current: theirs })
    return source('repo', 'review', body.text)
  }
  const fake = await editFromSection('Review a PR', { [`${F}/repo/review`]: theirs, [draftPath]: draft, [`PUT ${F}/repo/review`]: save })
  await waitFor(() => expect(code().text()).toBe(MINE))
  expect(await screen.findByText('The file changed on disk')).toBeTruthy()
  expect(button('Save').disabled).toBe(true)

  fireEvent.click(button('Keep mine'))
  const merged = written({ formatVersion: 1, name: 'Mine', steps: [{ id: 'ask', name: 'ask', kind: 'agent' }, { id: 'lint', name: 'lint', kind: 'agent' }] })
  await waitFor(() => expect(puts(fake.calls)).toEqual([{ baseHash: theirs.hash, text: merged }]))
  await waitFor(() => expect(screen.queryByText('The file changed on disk')).toBeNull())
  expect(code().text()).toBe(merged)
  await waitFor(() => expect(badge()).toBeNull())
})

test('undo and redo step through every edit, with typing that comes close together undone as one', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  let now = 1_000_000
  const at = (ms: number) => vi.setSystemTime((now += ms))
  at(0)
  await editFromSection('Review a PR')
  expect(button('Undo').disabled).toBe(true)

  code().type('a', 0)
  at(300)
  code().type('b', 1)
  at(300)
  code().type('c', 2)
  at(1000)
  code().type('d', 3)
  expect(code().text()).toBe(`abcd${REVIEW}`)

  code().press('z')
  expect(code().text()).toBe(`abc${REVIEW}`)
  code().press('z')
  expect(code().text()).toBe(REVIEW)
  expect(button('Undo').disabled).toBe(true)

  code().view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'Z', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }))
  expect(code().text()).toBe(`abc${REVIEW}`)
  fireEvent.click(button('Redo'))
  expect(code().text()).toBe(`abcd${REVIEW}`)
  expect(button('Redo').disabled).toBe(true)

  at(1000)
  code().setText(toml('Review it twice'))
  fireEvent.click(button('Apply'))
  await waitFor(() => expect(name()).toBe('Review it twice'))
  fireEvent.keyDown(button('Save'), { key: 'z', ctrlKey: true })
  expect(name()).toBe('Review a PR')
  expect(code().text()).toBe(toml('Review it twice'))

  fireEvent.click(button('Revert'))
  expect(code().text()).toBe(REVIEW)
  fireEvent.click(button('Undo'))
  expect(code().text()).toBe(toml('Review it twice'))

  fireEvent.click(button('Format'))
  await waitFor(() => expect(code().text()).toBe(`# formatted\n${toml('Review it twice')}`))
  fireEvent.click(button('Undo'))
  expect(code().text()).toBe(toml('Review it twice'))
  fireEvent.click(button('Undo'))
  expect(code().text()).toBe(`abcd${REVIEW}`)
})

test('Run… opens the start dialog for the saved file, and with unsaved changes offers to save them first', async () => {
  const saved = (body: { text: string }) => source('repo', 'review', body.text)
  const fake = await editFromSection('Review a PR', {
    [`PUT ${F}/repo/review`]: saved,
    'POST /v1/worktrees/w1/workflow-runs': { id: 'r1' },
    '/v1/worktrees/w1/workflow-runs': [],
  })
  const runs = () => fake.calls.filter((call) => call.method === 'POST' && call.path === '/v1/worktrees/w1/workflow-runs')

  code().setText(toml('Review it twice'))
  fireEvent.click(button('Run…'))
  let asking = await screen.findByRole('dialog', { name: 'Save before running?' })
  fireEvent.click(within(asking).getByRole('button', { name: 'Run the saved version' }))
  let starting = await screen.findByRole('dialog', { name: 'Run Review a PR' })
  fireEvent.click(within(starting).getByRole('button', { name: 'Cancel' }))
  expect(puts(fake.calls)).toEqual([])

  fireEvent.click(button('Run…'))
  asking = await screen.findByRole('dialog', { name: 'Save before running?' })
  fireEvent.click(within(asking).getByRole('button', { name: 'Save and run' }))
  starting = await screen.findByRole('dialog', { name: 'Run Review it twice' })
  expect(puts(fake.calls)).toEqual([{ baseHash: review.hash, text: toml('Review it twice') }])
  expect(screen.queryByRole('dialog', { name: 'Save before running?' })).toBeNull()

  fireEvent.click(within(starting).getByRole('button', { name: 'Run' }))
  await waitFor(() => expect(document.querySelector('.workflow-editor')).toBeNull())
  expect(runs().map((call) => call.body)).toEqual([{ workflowId: 'repo:review' }])
  expect(await screen.findByText('No runs on this worktree.')).toBeTruthy()

  await openSection()
  fireEvent.click(within(await waitFor(() => sectionRow('Review a PR'))).getByRole('button', { name: 'Edit' }))
  await waitFor(() => expect(button('Run…').disabled).toBe(false))
  fireEvent.click(button('Run…'))
  expect(await screen.findByRole('dialog', { name: /^Run / })).toBeTruthy()
  expect(screen.queryByRole('dialog', { name: 'Save before running?' })).toBeNull()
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
  await waitFor(() => expect(name()).toBe('Tidy up'))
  fireEvent.click(tab('Code'))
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
  await waitFor(() => expect(document.querySelector('.workflow-editor-path')?.textContent).toBe('/home/me/.gouda/workflows/review.toml'))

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
  expect(draftPuts(fake.calls)).toMatchObject([{ text: toml('Unsaved') }])
  await openSection()
  fireEvent.click(within(await waitFor(() => sectionRow('Review a PR'))).getByRole('button', { name: 'Edit' }))
  fireEvent.click(await screen.findByRole('tab', { name: 'Code' }))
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
  expect(document.querySelector('.workflow-editor')).toBeTruthy()
})
