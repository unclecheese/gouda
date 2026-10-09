import { cleanup, fireEvent, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { WorkflowCheck, WorkflowDef, WorkflowListing, WorkflowSource, WrittenByClaude } from '@gouda/plugin-workflows/contract.ts'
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
const source = (layer: 'repo' | 'user', file: string, text: string): WorkflowSource => ({
  id: `${layer}:${file}`,
  layer,
  file,
  path: layer === 'repo' ? `/code/alpha/.gouda/workflows/${file}.toml` : `/home/me/.gouda/workflows/${file}.toml`,
  text,
  hash: `hash of ${text}`,
  definition: def(/name = "(.*)"/.exec(text)?.[1] ?? file),
  problems: [],
})

const REVIEW = toml('Review a PR')
const TWICE = toml('Review it twice', 'posture = "gated"')
const USAGE = { inputTokens: 24_000, cacheReadTokens: 6000, outputTokens: 2000, costUsd: 0.12, turns: 2 }
const answer = (text: string, extra: Partial<WrittenByClaude> = {}): WrittenByClaude =>
  ({ toml: text, definition: def(/name = "(.*)"/.exec(text)?.[1] ?? 'review'), problems: [], usage: USAGE, attempts: 1, ...extra })

const check = (body: { text?: string }): WorkflowCheck => {
  const text = body.text!
  if (text.includes('[[steps]\n')) return { definition: null, problems: ['Invalid TOML at line 4'], toml: null }
  return { definition: def(/name = "(.*)"/.exec(text)?.[1] ?? 'review'), problems: [], toml: text }
}

const listing: WorkflowListing = { workflows: [{ id: 'repo:review', layer: 'repo', file: 'review', ...def('Review a PR') }], errors: [] }

const routes = (extra: Record<string, unknown> = {}) => ({
  '/v1/worktrees/w1/workflows': listing,
  '/v1/workflow-runs?limit=10': [],
  '/v1/workflow-runs/worktrees': [],
  '/v1/workflows/catalog': { kinds: [] },
  [`${F}/repo/review`]: source('repo', 'review', REVIEW),
  [`${F}/repo/review/draft`]: null,
  [`POST ${F}/repo/review/validate`]: check,
  ...extra,
})

const openSection = async () => {
  const item = (await screen.findAllByTitle('Flows')).find((el) => el.classList.contains('section-item'))!
  fireEvent.click(item)
}

/** Mounts the shell with Claude's route answering through `claude`, and opens Review a PR from the Workflows section. */
async function editReview(claude: unknown) {
  const fake = mountShell(routes({ [`POST ${F}/repo/review/claude`]: claude }))
  await openSection()
  const row = await waitFor(() => screen.getAllByRole('listitem').find((item) => item.textContent?.includes('Review a PR'))!)
  fireEvent.click(within(row).getByRole('button', { name: 'Edit' }))
  fireEvent.click(await screen.findByRole('tab', { name: 'Code' }))
  await waitFor(() => codeEditor(document, 'Workflow TOML'))
  return fake
}

const code = () => codeEditor(document, 'Workflow TOML')
const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement
const name = () => document.querySelector('.workflow-editor-name')!.textContent
const diff = (kind: 'add' | 'del') => [...document.querySelectorAll(`.workflow-claude-diff .diff-line[data-kind="${kind}"] .diff-text`)].map((line) => line.textContent)

async function revise(instruction: string) {
  fireEvent.click(button('Revise with Claude…'))
  const dialog = await screen.findByRole('dialog', { name: 'Revise with Claude' })
  fireEvent.input(within(dialog).getByRole('textbox', { name: 'What should change?' }), { target: { value: ` ${instruction}\n` } })
  fireEvent.click(within(dialog).getByRole('button', { name: 'Revise' }))
}

test('Revise with Claude… sends the open TOML and the instruction, shows the diff and its cost, and Apply is one undo step', async () => {
  const fake = await editReview(() => answer(TWICE, { attempts: 2 }))
  code().setText(`# mine\n${REVIEW}`)

  await revise('Gate it, and review it twice.')

  expect(screen.queryByRole('dialog', { name: 'Revise with Claude' })).toBeNull()
  await screen.findByText('Claude’s revision after 2 tries')
  expect(fake.calls.find((call) => call.path === `${F}/repo/review/claude`)!.body).toEqual({ instruction: 'Gate it, and review it twice.', toml: `# mine\n${REVIEW}` })
  expect(diff('del')).toEqual(['-# mine', '-name = "Review a PR"', '-'])
  expect(diff('add')).toEqual(['+name = "Review it twice"', '+posture = "gated"'])
  const usage = document.querySelector('.workflow-claude-usage')!
  expect(usage.textContent).toBe('$0.12 · 2 turns · 24k in, 2k out')
  expect(usage.getAttribute('title')).toBe('$0.12 · 2 turns · 24k in, 2k out · 6k cache reads')
  expect(code().text()).toBe(`# mine\n${REVIEW}`)

  fireEvent.click(within(screen.getByRole('region', { name: 'Claude’s revision' })).getByRole('button', { name: 'Apply' }))
  expect(code().text()).toBe(TWICE)
  expect(name()).toBe('Review it twice')
  expect(document.querySelector('.workflow-claude')).toBeNull()
  expect(button('Apply').disabled).toBe(true)

  fireEvent.click(button('Undo'))
  expect(code().text()).toBe(`# mine\n${REVIEW}`)
  expect(name()).toBe('Review a PR')
  fireEvent.click(button('Redo'))
  expect(code().text()).toBe(TWICE)
  expect(name()).toBe('Review it twice')
})

test('Cancel stops waiting for Claude, and Discard drops its answer', async () => {
  const asked: AbortSignal[] = []
  let reply: (written: WrittenByClaude) => void = () => {}
  await editReview((_body: unknown, options: { signal?: AbortSignal }) => {
    asked.push(options.signal!)
    return new Promise((resolve) => (reply = resolve))
  })

  await revise('Gate it.')
  expect((await screen.findByRole('status')).textContent).toContain('Claude is revising the workflow…')
  expect(button('Revise with Claude…').disabled).toBe(true)
  fireEvent.click(button('Cancel'))
  expect(asked[0]!.aborted).toBe(true)
  expect(document.querySelector('.workflow-claude')).toBeNull()
  reply(answer(TWICE))
  await Promise.resolve()
  expect(document.querySelector('.workflow-claude')).toBeNull()

  await revise('Gate it.')
  reply(answer(TWICE))
  await screen.findByText('Claude’s revision')
  fireEvent.click(within(screen.getByRole('region', { name: 'Claude’s revision' })).getByRole('button', { name: 'Discard' }))
  expect(document.querySelector('.workflow-claude')).toBeNull()
  expect(code().text()).toBe(REVIEW)
  expect(button('Undo').disabled).toBe(true)
})

test('a workflow Claude couldn’t get right shows its problems, and Open in Code view puts its last attempt in the text to finish', async () => {
  const broken = `${REVIEW}[[steps]\nid = "gate"\n`
  await editReview(() => answer(broken, { definition: null, problems: ['Invalid TOML at line 6'], attempts: 4 }))

  await revise('Add a gate.')

  const alert = await screen.findByRole('alert')
  expect(within(alert).getByText('Claude couldn’t write a valid workflow')).toBeTruthy()
  expect(alert.textContent).toContain('Its last attempt after 4 tries still has these problems:')
  expect([...within(alert).getByRole('list', { name: 'Claude’s problems' }).querySelectorAll('li')].map((item) => item.textContent)).toEqual(['Invalid TOML at line 6'])
  expect(alert.querySelector('.workflow-claude-usage')!.textContent).toBe('$0.12 · 2 turns · 24k in, 2k out')
  expect(within(alert).queryByRole('button', { name: 'Apply' })).toBeNull()

  fireEvent.click(within(alert).getByRole('button', { name: 'Open in Code view' }))
  expect(code().text()).toBe(broken)
  expect(screen.queryByText('Claude couldn’t write a valid workflow')).toBeNull()
  expect(name()).toBe('Review a PR')
  expect(button('Apply').disabled).toBe(false)
  fireEvent.click(button('Undo'))
  expect(code().text()).toBe(REVIEW)
})

test('when Claude can’t answer at all, the editor says why', async () => {
  await editReview(new ApiError(502, 'claude_failed', "The Claude CLI at /nowhere/claude wasn't found. Check the path in Settings."))

  await revise('Add a gate.')

  const alert = await screen.findByRole('alert')
  expect(within(alert).getByText('Claude couldn’t answer')).toBeTruthy()
  expect(alert.textContent).toContain("The Claude CLI at /nowhere/claude wasn't found. Check the path in Settings.")
  fireEvent.click(within(alert).getByRole('button', { name: 'Dismiss' }))
  expect(screen.queryByRole('alert')).toBeNull()
})

/** Mounts the shell, and drafts Tidy up in My workflows from New workflow…, with Claude's route answering through `claude`. */
async function draftTidy(claude: unknown) {
  const fake = mountShell(routes({
    [`POST ${F}`]: (body: { text?: string; preview?: boolean }) => source('user', 'tidy-up', body.text ?? toml('Tidy up')),
    [`POST ${F}/user/tidy-up/validate`]: check,
    [`POST ${F}/user/tidy-up/claude`]: claude,
  }))
  await openSection()
  fireEvent.click(await screen.findByRole('button', { name: 'New workflow…' }))
  const dialog = await screen.findByRole('dialog', { name: 'New workflow' })
  fireEvent.click(within(dialog).getByRole('radio', { name: 'My workflows' }))
  fireEvent.input(within(dialog).getByRole('textbox', { name: 'Name' }), { target: { value: 'Tidy up' } })
  expect(within(dialog).queryByRole('button', { name: 'Draft with Claude' })).toBeNull()
  fireEvent.input(within(dialog).getByRole('textbox', { name: 'What should it do?' }), { target: { value: ' Delete merged branches.\n' } })
  fireEvent.click(within(dialog).getByRole('button', { name: 'Draft with Claude' }))
  return fake
}

const creates = (fake: { calls: Array<{ method: string; path: string; body?: unknown }> }) => fake.calls.filter((call) => call.method === 'POST' && call.path === F).map((call) => call.body)

test('New workflow… with a description has Claude draft it for review, and its file is written only once the draft is applied', async () => {
  const drafted = toml('Tidy up', 'posture = "autonomous"')
  const fake = await draftTidy(() => answer(drafted))

  await screen.findByText('Claude’s draft')
  fireEvent.click(screen.getByRole('tab', { name: 'Code' }))
  expect(fake.calls.find((call) => call.path === `${F}/user/tidy-up/claude`)!.body).toEqual({ instruction: 'Delete merged branches.', name: 'Tidy up' })
  expect(creates(fake)).toEqual([{ layer: 'user', name: 'Tidy up', preview: true }])
  expect(fake.calls.some((call) => call.path.startsWith(`${F}/user/tidy-up/draft`))).toBe(false)
  expect(code().text()).toBe(toml('Tidy up'))
  expect(diff('add')).toEqual(['+posture = "autonomous"'])
  expect(button('Run…').disabled).toBe(true)

  fireEvent.click(within(screen.getByRole('region', { name: 'Claude’s draft' })).getByRole('button', { name: 'Apply' }))
  expect(code().text()).toBe(drafted)
  await waitFor(() => expect(creates(fake)).toEqual([{ layer: 'user', name: 'Tidy up', preview: true }, { layer: 'user', name: 'Tidy up', text: drafted }]))
  await waitFor(() => expect(button('Run…').disabled).toBe(false))
  expect(document.querySelector('.workflow-editor-head')!.textContent).not.toContain('Unsaved changes')
})

test('a new workflow whose draft fails or is discarded is never written, and one finished by hand is written by Save anyway', async () => {
  const broken = `${toml('Tidy up')}[[steps]\nid = "gate"\n`
  const answers: unknown[] = [new ApiError(502, 'claude_failed', 'Claude took too long to answer.'), answer(toml('Tidy up', 'posture = "gated"')), answer(broken, { definition: null, problems: ['Invalid TOML at line 6'] })]
  const fake = await draftTidy(() => {
    const next = answers.shift()
    if (next instanceof Error) throw next
    return next
  })

  const failed = await screen.findByRole('alert')
  fireEvent.click(within(failed).getByRole('button', { name: 'Dismiss' }))
  await revise('Gate it.')
  await screen.findByText('Claude’s revision')
  fireEvent.click(within(screen.getByRole('region', { name: 'Claude’s revision' })).getByRole('button', { name: 'Discard' }))
  expect(creates(fake)).toEqual([{ layer: 'user', name: 'Tidy up', preview: true }])

  await revise('Add a gate.')
  fireEvent.click(within(await screen.findByRole('alert')).getByRole('button', { name: 'Open in Code view' }))
  expect(code().text()).toBe(broken)
  fireEvent.click(button('Save'))
  const held = await screen.findByText('This workflow has problems')
  expect(creates(fake)).toEqual([{ layer: 'user', name: 'Tidy up', preview: true }])
  fireEvent.click(within(held.closest('[role="alert"]')!).getByRole('button', { name: 'Save anyway' }))
  await waitFor(() => expect(creates(fake)).toEqual([{ layer: 'user', name: 'Tidy up', preview: true }, { layer: 'user', name: 'Tidy up', text: broken }]))
})
