import { expect, test } from 'vitest'
import { closeTabsUnder, isUnder, type OpenTabs } from './tabs.ts'

const tabs = (active: string | null, ...paths: string[]): OpenTabs => ({ files: paths.map((path) => ({ path, ephemeral: path.endsWith('.md') })), active })

test('a path is under itself and its folders, not under a sibling sharing a prefix', () => {
  expect(isUnder('src/a.ts', 'src/a.ts')).toBe(true)
  expect(isUnder('src/lib/a.ts', 'src')).toBe(true)
  expect(isUnder('src-old/a.ts', 'src')).toBe(false)
  expect(isUnder('src', 'src/lib')).toBe(false)
})

test('closing tabs under a folder keeps the rest in order, with their preview state', () => {
  expect(closeTabsUnder(tabs('b.md', 'src/a.ts', 'b.md', 'src/lib/c.ts', 'src-old/d.ts'), 'src')).toEqual({
    files: [{ path: 'b.md', ephemeral: true }, { path: 'src-old/d.ts', ephemeral: false }],
    active: 'b.md',
  })
})

test('closing the active tab hands front to the nearest tab left', () => {
  expect(closeTabsUnder(tabs('src/lib/c.ts', 'b.md', 'src/a.ts', 'src/lib/c.ts', 'e.ts'), 'src').active).toBe('e.ts')
  expect(closeTabsUnder(tabs('src/a.ts', 'b.md', 'src/a.ts'), 'src').active).toBe('b.md')
  expect(closeTabsUnder(tabs('src/a.ts', 'src/a.ts'), 'src/a.ts')).toEqual({ files: [], active: null })
})

test('nothing under the path leaves the tabs as they were', () => {
  const open = tabs('b.md', 'b.md')
  expect(closeTabsUnder(open, 'src')).toBe(open)
})
