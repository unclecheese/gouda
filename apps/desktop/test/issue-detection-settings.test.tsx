import { cleanup, fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { afterEach, expect, test } from 'vitest'
import { DEFAULT_ISSUE_DETECTION, type SourceConnection, type SourceProviderInfo } from '@gouda/plugin-sources/contract.ts'
import { SourcesSettings } from '@gouda/plugin-sources/client/SourcesSettings.tsx'
import { ApiError } from '../src/api/client.ts'
import { fakeApi } from './fake-api.ts'

afterEach(cleanup)

const LINEAR: SourceProviderInfo = { id: 'linear', label: 'Linear', fields: [], hint: '' }
const acme: SourceConnection = { id: 'c1', provider: 'linear', label: 'Linear · Acme', account: 'Ada Lovelace', status: 'connected', createdAt: 1 }
const DETECTION = '/v1/projects/p1/sources/detection'
const PATTERN = 'Each source’s own, such as ENG-42'

function mount(routes: Record<string, unknown> = {}) {
  const fake = fakeApi({
    '/v1/sources/providers': [LINEAR],
    '/v1/sources/connections': [acme],
    '/v1/sources/connections/c1/scopes': [{ id: 'team:t-eng', label: 'Engineering' }],
    '/v1/projects/p1/sources': [{ connectionId: 'c1', scopeId: 'team:t-eng' }],
    [DETECTION]: DEFAULT_ISSUE_DETECTION,
    ...routes,
  })
  let save: (() => Promise<boolean>) | undefined
  render(() => <SourcesSettings api={fake.api} projectId="p1" register={(s) => (save = s)} />)
  return { fake, save: () => save!() }
}

const puts = (fake: ReturnType<typeof fakeApi>) => fake.calls.filter((call) => call.method === 'PUT')

test('a project looks for its issues where it’s told, with its own pattern, and saves only a change', async () => {
  const { fake, save } = mount({ [`PUT ${DETECTION}`]: (body: unknown) => body })
  const description = await screen.findByLabelText('Pull request description')
  expect((screen.getByLabelText('Branch name') as HTMLInputElement).checked).toBe(true)
  expect((screen.getByLabelText('Pull request title') as HTMLInputElement).checked).toBe(true)
  expect((description as HTMLInputElement).checked).toBe(false)
  expect(await save()).toBe(true)
  expect(puts(fake)).toEqual([])

  fireEvent.click(description)
  fireEvent.input(screen.getByPlaceholderText(PATTERN), { target: { value: ' Completes ([a-z]+-\\d+) ' } })
  expect(await save()).toBe(true)
  expect(puts(fake)).toEqual([{ method: 'PUT', path: DETECTION, body: { pattern: 'Completes ([a-z]+-\\d+)', branch: true, title: true, description: true } }])
  expect(await save()).toBe(true)
  expect(puts(fake)).toHaveLength(1)
})

test('a pattern the service turns down keeps the dialog open and says why', async () => {
  const { save } = mount({ [`PUT ${DETECTION}`]: new ApiError(400, 'invalid_pattern', 'That isn’t a regular expression Gouda can use.') })
  fireEvent.input(await screen.findByPlaceholderText(PATTERN), { target: { value: '(' } })
  expect(await save()).toBe(false)
  await waitFor(() => expect(screen.getByText('That isn’t a regular expression Gouda can use.')).toBeTruthy())
})
