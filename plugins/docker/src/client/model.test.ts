import { expect, test } from 'vitest'
import type { DockerContainerSummary } from '../contract.ts'
import { containerTone, filterContainers, groupContainers, shortStatus } from './model.ts'

const c = (name: string, state: string, project: string | null = null, service: string | null = null): DockerContainerSummary => ({
  id: name, name, image: `${name}-image`, state, status: '', createdAt: null, ports: [], composeProject: project, composeService: service, composeWorkingDir: null, labels: {},
})

test('shortStatus shortens the sentences docker writes', () => {
  expect(shortStatus('Up 6 hours (healthy)')).toBe('Up 6h')
  expect(shortStatus('Exited (137) 31 minutes ago')).toBe('Exited 31m ago')
  expect(shortStatus('Up About an hour')).toBe('Up 1h')
  expect(shortStatus('Up Less than a second')).toBe('Up <1s')
  expect(shortStatus('Up 2 weeks (Paused)')).toBe('Up 2w')
  expect(shortStatus('Created')).toBe('Created')
})

test('state tones follow docker states', () => {
  expect(['running', 'paused', 'restarting', 'exited', 'dead', 'created'].map(containerTone)).toEqual(['ok', 'warn', 'warn', 'danger', 'danger', 'muted'])
})

test('groups put active projects first by label, with loose containers as groups of one', () => {
  const groups = groupContainers([
    c('zeta', 'running'),
    c('shop-web', 'running', 'shop', 'web'),
    c('shop-db', 'exited', 'shop', 'db'),
    c('old-db', 'exited', 'old', 'db'),
    c('alpha', 'exited'),
  ])
  expect(groups.map((g) => [g.project ?? g.containers[0]!.name, g.running])).toEqual([['shop', 1], ['zeta', 1], ['alpha', 0], ['old', 0]])
  expect(groups[0]!.containers.map((x) => x.composeService)).toEqual(['db', 'web'])
})

test('the filter matches name, image and compose project', () => {
  const list = [c('web', 'running', 'shop'), c('db', 'running'), c('cache', 'running')]
  expect(filterContainers(list, 'SHOP').map((x) => x.name)).toEqual(['web'])
  expect(filterContainers(list, 'db-image').map((x) => x.name)).toEqual(['db'])
  expect(filterContainers(list, ' ').map((x) => x.name)).toEqual(['web', 'db', 'cache'])
})
