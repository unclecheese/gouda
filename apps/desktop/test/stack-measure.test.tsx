import { cleanup, fireEvent, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { StackMeasureSettings } from '@gouda/plugin-github/contract.ts'
import type { Badge } from '@gouda/plugin-badges/contract.ts'
import { mountShell } from './pr-support.tsx'

beforeEach(() => localStorage.clear())
afterEach(cleanup)

const SETTINGS: StackMeasureSettings = { command: 'time-it {url}', unit: 'ms', samples: 2, badgeId: 'b1' }
const badge = (id: string, label: string, linkKind: Badge['linkKind']): Badge => ({ id, label, source: 'user', shows: 'all', linkKind, link: 'https://x', check: 'none', checkCommand: '', needs: null, actions: [] })

test('the Stacks page of Project settings saves the measure command Claude runs, and the badge it runs against', async () => {
  const { calls } = mountShell({
    '/v1/projects/p1/icon-suggestion': { path: null },
    '/v1/projects/p1/stack-measure': { command: '', unit: 'ms', samples: 5, badgeId: null },
    'PUT /v1/projects/p1/stack-measure': SETTINGS,
    '/v1/projects/p1/badges': { badges: [badge('b1', 'Review App', 'command'), badge('b2', 'Docs', 'none')] },
  })
  await waitFor(() => expect(document.querySelector('.project-tile')).not.toBeNull())
  fireEvent.contextMenu(document.querySelector('.project-tile')!)
  fireEvent.click(await screen.findByText('Project settings…'))
  const settings = within(await screen.findByRole('dialog', { name: 'Project settings' }))
  fireEvent.click(within(settings.getByRole('navigation', { name: 'Project settings pages' })).getByRole('button', { name: 'Stacks' }))

  const against = (await settings.findByLabelText('Against')) as HTMLSelectElement
  await waitFor(() => expect([...against.options].map((o) => o.textContent)).toEqual(['Nothing', 'Review App']))
  fireEvent.input(settings.getByLabelText('Measure command'), { target: { value: 'time-it {url}' } })
  fireEvent.change(against, { target: { value: 'b1' } })
  fireEvent.input(settings.getByLabelText('Samples of each branch'), { target: { value: '2' } })
  fireEvent.click(settings.getByRole('button', { name: 'save' }))

  await waitFor(() => expect(calls).toContainEqual({ method: 'PUT', path: '/v1/projects/p1/stack-measure', body: SETTINGS }))
})
