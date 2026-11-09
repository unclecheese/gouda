import { cleanup, render, waitFor } from '@solidjs/testing-library'
import { afterEach, expect, test } from 'vitest'
import { diffLines } from '@gouda/core/diff-lines.ts'
import { DiffLines } from '@gouda/plugin-changes/client/DiffLines.tsx'

afterEach(cleanup)

const rows = diffLines(['@@ -1,2 +1,2 @@', ' const a = 1', "-let b = 'old'", "+let b = 'new'"].join('\n'))
const text = (container: HTMLElement) => [...container.querySelectorAll('.diff-text')].map((line) => line.textContent)
const spans = (line: Element) => [...line.querySelectorAll('.diff-text span[class]')].map((span) => span.textContent)

test('a diff with a path is coloured by its grammar, its text unchanged, with the colours in a stylesheet', async () => {
  const { container } = render(() => <DiffLines rows={rows} path="src/a.ts" />)
  const lines = () => [...container.querySelectorAll('.diff-line')]
  await waitFor(() => expect(spans(lines()[1]!)).toContain('const'))
  expect(spans(lines()[2]!)).toEqual(expect.arrayContaining(['let', "'old'"]))
  expect(spans(lines()[3]!)).toEqual(expect.arrayContaining(['let', "'new'"]))
  expect(text(container)).toEqual(['@@ -1,2 +1,2 @@', ' const a = 1', "-let b = 'old'", "+let b = 'new'"])
  const keyword = lines()[1]!.querySelector('.diff-text span[class]')!.className
  expect([...document.head.querySelectorAll('style')].some((style) => style.textContent?.includes(`.${keyword}`))).toBe(true)
})

test('a find match keeps its mark across the coloured stretches it spans', async () => {
  const { container } = render(() => <DiffLines rows={rows} path="src/a.ts" find="b = 'n" />)
  await waitFor(() => expect(container.querySelector('.diff-match span[class]')).not.toBeNull())
  const marks = [...container.querySelectorAll('.diff-match')]
  expect(marks.map((mark) => mark.textContent)).toEqual(["b = 'n"])
  expect(text(container)).toEqual(['@@ -1,2 +1,2 @@', ' const a = 1', "-let b = 'old'", "+let b = 'new'"])
})

test('a diff without a path stays plain', async () => {
  const { container } = render(() => <DiffLines rows={rows} />)
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(container.querySelector('.diff-text span[class]')).toBeNull()
  expect(text(container)).toEqual(['@@ -1,2 +1,2 @@', ' const a = 1', "-let b = 'old'", "+let b = 'new'"])
})
