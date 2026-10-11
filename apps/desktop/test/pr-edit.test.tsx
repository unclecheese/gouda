import { cleanup, fireEvent, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { ApiError } from '../src/api/client.ts'
import { openPr, PR_PATH, pullDetail, section } from './pr-support.tsx'

beforeEach(() => localStorage.clear())
afterEach(cleanup)

const patches = (fake: Awaited<ReturnType<typeof openPr>>) => fake.calls.filter((c) => c.method === 'PATCH' && c.path === PR_PATH).map((c) => c.body)
const edited = (current: Record<string, string | null>) => new ApiError(409, 'pull_edited', 'pull_edited', { current })
const titleInput = () => screen.getByLabelText('Title') as HTMLInputElement
const descriptionBox = () => within(section('Description')!).getByLabelText('Description') as HTMLTextAreaElement

test('clicking the title edits it in place, and Enter saves it from the title it began with', async () => {
  const fake = await openPr({ [`PATCH ${PR_PATH}`]: { title: 'Add more widgets', body: null } })

  fireEvent.click(screen.getByRole('button', { name: 'Add widgets' }))
  expect(titleInput().value).toBe('Add widgets')
  fake.routes[PR_PATH] = pullDetail({ pull: { title: 'Add more widgets' } })
  fireEvent.input(titleInput(), { target: { value: 'Add more widgets' } })
  fireEvent.keyDown(titleInput(), { key: 'Enter' })

  await waitFor(() => expect(screen.queryByLabelText('Title')).toBeNull())
  expect(patches(fake)).toEqual([{ title: 'Add more widgets', base: { title: 'Add widgets' } }])
  expect(document.querySelector('.pr-title')!.textContent).toBe('Add more widgets')
})

test('Escape, or saving the title unchanged, closes the box without writing', async () => {
  const fake = await openPr()

  fireEvent.click(screen.getByRole('button', { name: 'Add widgets' }))
  fireEvent.input(titleInput(), { target: { value: 'Something else' } })
  fireEvent.keyDown(titleInput(), { key: 'Escape' })
  expect(screen.queryByLabelText('Title')).toBeNull()

  fireEvent.click(screen.getByRole('button', { name: 'Add widgets' }))
  expect(titleInput().value).toBe('Add widgets')
  fireEvent.click(screen.getByRole('button', { name: 'Save title' }))
  await waitFor(() => expect(screen.queryByLabelText('Title')).toBeNull())
  expect(patches(fake)).toEqual([])
})

test('the description edits as markdown in a text box, and saves from the body it began with', async () => {
  const fake = await openPr({
    [PR_PATH]: pullDetail({ pull: { body: 'Adds **widgets**.', bodyHtml: '<p>Adds <strong>widgets</strong>.</p>' } }),
    [`PATCH ${PR_PATH}`]: { title: 'Add widgets', body: 'Adds **more** widgets.' },
  })

  fireEvent.click(within(section('Description')!).getByLabelText('Edit description'))
  expect(descriptionBox().value).toBe('Adds **widgets**.')
  fireEvent.input(descriptionBox(), { target: { value: 'Adds **more** widgets.' } })
  fireEvent.click(within(section('Description')!).getByRole('button', { name: 'Save' }))

  await waitFor(() => expect(within(section('Description')!).queryByLabelText('Description')).toBeNull())
  expect(patches(fake)).toEqual([{ body: 'Adds **more** widgets.', base: { body: 'Adds **widgets**.' } }])
})

test('an empty description offers Add description, which starts from nothing', async () => {
  const fake = await openPr({ [`PATCH ${PR_PATH}`]: { title: 'Add widgets', body: 'Now described.' } })

  fireEvent.click(within(section('Description')!).getByRole('button', { name: 'Add description' }))
  expect(descriptionBox().value).toBe('')
  fireEvent.input(descriptionBox(), { target: { value: 'Now described.' } })
  fireEvent.click(within(section('Description')!).getByRole('button', { name: 'Save' }))

  await waitFor(() => expect(patches(fake)).toEqual([{ body: 'Now described.', base: { body: null } }]))
})

test('a description being written outlives a remount', async () => {
  await openPr()
  fireEvent.click(within(section('Description')!).getByRole('button', { name: 'Add description' }))
  fireEvent.input(descriptionBox(), { target: { value: 'Half written' } })
  cleanup()

  await openPr()

  expect(descriptionBox().value).toBe('Half written')
})

test('a description draft keeps the body it began from, so GitHub changing it meanwhile still asks Keep mine or Use theirs', async () => {
  await openPr({ [PR_PATH]: pullDetail({ pull: { body: 'Old.', bodyHtml: '<p>Old.</p>' } }) })
  fireEvent.click(within(section('Description')!).getByLabelText('Edit description'))
  fireEvent.input(descriptionBox(), { target: { value: 'Mine.' } })
  cleanup()

  const fake = await openPr({
    [PR_PATH]: pullDetail({ pull: { body: 'Theirs.', bodyHtml: '<p>Theirs.</p>' } }),
    [`PATCH ${PR_PATH}`]: edited({ body: 'Theirs.' }),
  })
  fireEvent.click(within(section('Description')!).getByRole('button', { name: 'Save' }))

  const alert = await within(section('Description')!).findByRole('alert')
  expect(alert.textContent).toContain('Theirs.')
  expect(patches(fake)).toEqual([{ body: 'Mine.', base: { body: 'Old.' } }])
})

test('a title changed on GitHub meanwhile asks Keep mine or Use theirs, and Keep mine saves over theirs', async () => {
  const fake = await openPr({ [`PATCH ${PR_PATH}`]: edited({ title: 'Theirs' }) })
  fireEvent.click(screen.getByRole('button', { name: 'Add widgets' }))
  fireEvent.input(titleInput(), { target: { value: 'Mine' } })
  fireEvent.keyDown(titleInput(), { key: 'Enter' })

  const alert = await screen.findByRole('alert')
  expect(within(alert).getByText('Changed on GitHub since you started')).toBeTruthy()
  expect(alert.textContent).toContain('Theirs')
  expect(titleInput().value).toBe('Mine')

  fake.routes[`PATCH ${PR_PATH}`] = { title: 'Mine', body: null }
  fireEvent.click(within(alert).getByRole('button', { name: 'Keep mine' }))

  await waitFor(() => expect(screen.queryByLabelText('Title')).toBeNull())
  expect(patches(fake).at(-1)).toEqual({ title: 'Mine', base: { title: 'Theirs' } })
  expect(screen.queryByText('Changed on GitHub since you started')).toBeNull()
})

test('Use theirs drops the edit and shows what GitHub has', async () => {
  const fake = await openPr({
    [PR_PATH]: pullDetail({ pull: { body: 'Old.', bodyHtml: '<p>Old.</p>' } }),
    [`PATCH ${PR_PATH}`]: edited({ body: 'Theirs.' }),
  })
  fireEvent.click(within(section('Description')!).getByLabelText('Edit description'))
  fireEvent.input(descriptionBox(), { target: { value: 'Mine.' } })
  fireEvent.click(within(section('Description')!).getByRole('button', { name: 'Save' }))
  const alert = await within(section('Description')!).findByRole('alert')
  expect(alert.textContent).toContain('Theirs.')

  fake.routes[PR_PATH] = pullDetail({ pull: { body: 'Theirs.', bodyHtml: '<p>Theirs.</p>' } })
  fireEvent.click(within(alert).getByRole('button', { name: 'Use theirs' }))

  await waitFor(() => expect(section('Description')!.textContent).toContain('Theirs.'))
  expect(within(section('Description')!).queryByLabelText('Description')).toBeNull()
  expect(patches(fake)).toHaveLength(1)
  cleanup()
  await openPr()
  expect(within(section('Description')!).queryByLabelText('Description')).toBeNull()
})
