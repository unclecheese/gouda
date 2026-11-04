import { cleanup, fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { afterEach, expect, test, vi } from 'vitest'
import { Markdown } from '@gouda/plugin-agents/client/markdown.tsx'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const TEXT = ['Run these:', '', '```sh', 'runn_staging_app() {', '  echo "$1"', '}', '```', '', 'and `inline code` stays as it is.'].join('\n')

test('each code block has a button that copies it as written, and says so for a moment', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
  render(() => <Markdown text={TEXT} />)
  const button = screen.getByRole('button', { name: 'copy' })
  expect(document.querySelectorAll('.code-copy')).toHaveLength(1)

  vi.useFakeTimers({ shouldAdvanceTime: true })
  fireEvent.click(button)
  expect(writeText).toHaveBeenCalledWith('runn_staging_app() {\n  echo "$1"\n}\n')
  await waitFor(() => expect(button.textContent).toBe('copied'))
  vi.advanceTimersByTime(1500)
  expect(button.textContent).toBe('copy')
})

test('a code block’s file paths stay plain, and the button sits beside the code rather than in it', () => {
  render(() => <Markdown text={'```\n/code/alpha/a.ts\n```'} files />)
  expect(document.querySelector('.code-block pre')!.textContent).toBe('/code/alpha/a.ts\n')
  expect(document.querySelector('pre .code-copy')).toBeNull()
  expect(document.querySelector('pre a')).toBeNull()
})

const TABLE = ['| File | Change |', '| --- | :-: |', '| `src/a.ts` | **added** |', '| [b](https://example.com) | a \\| b |'].join('\n')

test('each table has a button that copies it as the Markdown it was written in, inside a list too', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
  render(() => <Markdown text={`Here's what changed:\n\n${TABLE}\n\n- and in a list:\n\n  | A | B |\n  | - | - |\n  | 1 | 2 |\n`} files />)
  const buttons = screen.getAllByRole('button', { name: 'copy' })
  expect(buttons.map((button) => button.title)).toEqual(['Copy as Markdown', 'Copy as Markdown'])
  expect(document.querySelectorAll('.table-block table')).toHaveLength(2)

  fireEvent.click(buttons[0]!)
  expect(writeText).toHaveBeenCalledWith(TABLE)
  await waitFor(() => expect(buttons[0]!.textContent).toBe('copied'))
  fireEvent.click(buttons[1]!)
  expect(writeText).toHaveBeenLastCalledWith('| A | B |\n| - | - |\n| 1 | 2 |')
})

test('while a table is written as HTML, no table has a button, since its Markdown can’t be told apart', () => {
  render(() => <Markdown text={`<table><tr><td>raw</td></tr></table>\n\n${TABLE}\n`} />)
  expect(document.querySelectorAll('table')).toHaveLength(2)
  expect(screen.queryByRole('button', { name: 'copy' })).toBeNull()
})
