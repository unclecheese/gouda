import { expect, test } from 'vitest'
import { diffLines } from '@gouda/core/diff-lines.ts'
import { parserFor, MAX_HIGHLIGHT_CHARACTERS } from '@gouda/ui/code-editor/language.ts'
import { diffTokens, type RowTokens } from '../src/client/diff-syntax.ts'
import type { DiffRow } from '../src/client/model.ts'

/** Each row's coloured stretches as `text:class`, so a test can name what's coloured and compare classes. */
function coloured(rows: DiffRow[], tokens: RowTokens): (string[] | undefined)[] {
  return rows.map((row, index) => {
    const line = tokens[index]
    if (!line || row.kind === 'gap') return undefined
    return line.map((token) => `${row.text.slice(token.from, token.to)}:${token.className}`)
  })
}

const texts = (stretches: string[] | undefined) => stretches?.map((stretch) => stretch.slice(0, stretch.lastIndexOf(':')))
const classOf = (stretches: string[] | undefined, text: string) => stretches?.find((stretch) => stretch.startsWith(`${text}:`))?.slice(text.length + 1)

test('added and context lines are read as the new file and removed lines as the old, and hunk rows get no colours', async () => {
  const parser = (await parserFor('src/a.ts'))!
  const rows = diffLines(['@@ -1,3 +1,3 @@', ' const a = 1', "-let b = 'old'", "+let b = 'new'", ' export { a, b }'].join('\n'))
  const lines = coloured(rows, diffTokens(rows, parser))
  expect(lines[0]).toBeUndefined()
  expect(texts(lines[1])).toEqual(expect.arrayContaining(['const', '1']))
  expect(texts(lines[2])).toEqual(expect.arrayContaining(['let', "'old'"]))
  expect(texts(lines[3])).toEqual(expect.arrayContaining(['let', "'new'"]))
  expect(texts(lines[4])).toContain('export')
  expect(classOf(lines[2], 'let')).toBe(classOf(lines[1], 'const'))
  expect(classOf(lines[3], "'new'")).not.toBe(classOf(lines[3], 'let'))
})

test('a comment a hunk leaves open ends with that hunk', async () => {
  const parser = (await parserFor('src/a.ts'))!
  const rows = diffLines(['@@ -1,2 +1,2 @@', ' /* opened', '+y', '@@ -40,1 +40,1 @@', '+const z = 2'].join('\n'))
  const lines = coloured(rows, diffTokens(rows, parser))
  expect(texts(lines[1])).toEqual(['/* opened'])
  expect(texts(lines[2])).toEqual(['y'])
  expect(classOf(lines[2], 'y')).toBe(classOf(lines[1], '/* opened'))
  expect(texts(lines[4])).toEqual(expect.arrayContaining(['const', '2']))
  expect(classOf(lines[4], 'const')).not.toBe(classOf(lines[1], '/* opened'))
})

test('a grammar written as a stream colours its lines too', async () => {
  const parser = (await parserFor('scripts/build.sh'))!
  const rows = diffLines(['@@ -1,1 +1,1 @@', '+echo "hi" # say hello'].join('\n'))
  const lines = coloured(rows, diffTokens(rows, parser))
  expect(texts(lines[1])).toEqual(expect.arrayContaining(['"hi"', '# say hello']))
})

test('a diff too long to parse, or a file with no grammar, gets no colours', async () => {
  const parser = (await parserFor('src/a.ts'))!
  const long = 'x'.repeat(MAX_HIGHLIGHT_CHARACTERS)
  const rows = diffLines(['@@ -1,1 +1,1 @@', `+const a = '${long}'`].join('\n'))
  expect(diffTokens(rows, parser).filter(Boolean)).toEqual([])
  expect(await parserFor('notes/readme.unheardof')).toBeNull()
})
