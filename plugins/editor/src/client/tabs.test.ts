import { expect, test } from 'vitest'
import { movedPath, under } from './paths.ts'
import { closeTabsUnder, renameExpanded, renameTabs, type OpenTabs } from './tabs.ts'

test('a path is under itself and its folders, never a sibling sharing a prefix', () => {
  expect(under('src', 'src')).toBe(true)
  expect(under('src/a.ts', 'src')).toBe(true)
  expect(under('src/lib/deep.ts', 'src')).toBe(true)
  expect(under('src2/a.ts', 'src')).toBe(false)
  expect(under('sr', 'src')).toBe(false)
  expect(under('src', 'src/lib')).toBe(false)
})

test('a rename moves the path itself and everything under it', () => {
  expect(movedPath('src/a.ts', 'src/a.ts', 'src/b.ts')).toBe('src/b.ts')
  expect(movedPath('src/lib/deep.ts', 'src', 'source')).toBe('source/lib/deep.ts')
  expect(movedPath('src2/a.ts', 'src', 'source')).toBe('src2/a.ts')
})

test('renamed tabs keep their order, preview state and the active tab', () => {
  const tabs = {
    files: [
      { path: 'README.md', ephemeral: false },
      { path: 'src/a.ts', ephemeral: false },
      { path: 'src/lib/deep.ts', ephemeral: true },
    ],
    active: 'src/lib/deep.ts',
  }
  expect(renameTabs(tabs, 'src', 'source')).toEqual({
    files: [
      { path: 'README.md', ephemeral: false },
      { path: 'source/a.ts', ephemeral: false },
      { path: 'source/lib/deep.ts', ephemeral: true },
    ],
    active: 'source/lib/deep.ts',
  })
  expect(renameTabs(tabs, 'README.md', 'READ.md')).toEqual({ files: [{ path: 'READ.md', ephemeral: false }, ...tabs.files.slice(1)], active: 'src/lib/deep.ts' })
})

test('a tab left at the new name, for a file that has gone, gives way to the renamed one', () => {
  const tabs = { files: [{ path: 'b.ts', ephemeral: false }, { path: 'a.ts', ephemeral: false }], active: 'b.ts' }
  expect(renameTabs(tabs, 'a.ts', 'b.ts')).toEqual({ files: [{ path: 'b.ts', ephemeral: false }], active: 'b.ts' })
})

test('open folders under a renamed folder stay open under the new name', () => {
  const expanded = new Set(['src', 'src/lib', 'src2', 'docs'])
  expect([...renameExpanded(expanded, 'src', 'source')].sort()).toEqual(['docs', 'source', 'source/lib', 'src2'])
  expect(renameExpanded(expanded, 'README.md', 'READ.md')).toEqual(expanded)
})

const tabs = (active: string | null, ...paths: string[]): OpenTabs => ({ files: paths.map((path) => ({ path, ephemeral: path.endsWith('.md') })), active })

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
