import { cleanup, fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { createSignal, Show } from 'solid-js'
import { afterEach, expect, test, vi } from 'vitest'
import { InlineInput } from '@gouda/ui/kit.tsx'
import { ApiError } from '../src/api/client.ts'

afterEach(cleanup)

function mount(props: { value?: string; onCommit?(value: string): void | Promise<void> } = {}) {
  const onCommit = vi.fn(props.onCommit ?? (() => {}))
  const onCancel = vi.fn()
  const [open, setOpen] = createSignal(true)
  render(() => (
    <Show when={open()}>
      <InlineInput
        label="Name"
        value={props.value}
        onCommit={async (value) => {
          await onCommit(value)
          setOpen(false)
        }}
        onCancel={(leaving) => {
          onCancel(leaving)
          setOpen(false)
        }}
      />
    </Show>
  ))
  const input = () => screen.getByRole('textbox', { name: 'Name' }) as HTMLInputElement
  return { onCommit, onCancel, input, gone: () => expect(screen.queryByRole('textbox', { name: 'Name' })).toBeNull() }
}

const type = (input: HTMLInputElement, value: string) => fireEvent.input(input, { target: { value } })

test('it takes focus and selects the name without its extension', () => {
  const { input } = mount({ value: 'strings.test.ts' })
  expect(document.activeElement).toBe(input())
  expect([input().selectionStart, input().selectionEnd]).toEqual([0, 'strings.test'.length])
})

test('a name with no extension, or only a leading dot, is selected whole', () => {
  const { input } = mount({ value: '.gitignore' })
  expect([input().selectionStart, input().selectionEnd]).toEqual([0, '.gitignore'.length])
})

test('Enter commits what was typed and Escape cancels', async () => {
  const first = mount()
  type(first.input(), 'lib/new.ts')
  fireEvent.keyDown(first.input(), { key: 'Enter' })
  expect(first.onCommit).toHaveBeenCalledWith('lib/new.ts')
  await waitFor(first.gone)
  cleanup()

  const second = mount({ value: 'a.ts' })
  fireEvent.keyDown(second.input(), { key: 'Escape' })
  expect(second.onCancel).toHaveBeenCalledWith(false)
  expect(second.onCommit).not.toHaveBeenCalled()
  second.gone()
})

test('blur commits a name and cancels when there is none', async () => {
  const first = mount()
  type(first.input(), 'notes.md')
  fireEvent.blur(first.input())
  expect(first.onCommit).toHaveBeenCalledWith('notes.md')
  await waitFor(first.gone)
  cleanup()

  const second = mount()
  fireEvent.blur(second.input())
  expect(second.onCancel).toHaveBeenCalledWith(true)
  expect(second.onCommit).not.toHaveBeenCalled()
})

test('a refused commit shows why under the box and keeps the text, until it is changed', async () => {
  const { input, onCommit } = mount({ onCommit: (value) => (value === 'a.ts' ? Promise.reject(new ApiError(409, 'exists', 'a.ts already exists.')) : undefined) })
  type(input(), 'a.ts')
  fireEvent.keyDown(input(), { key: 'Enter' })
  await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('a.ts already exists.'))
  expect(input().value).toBe('a.ts')
  expect(input().getAttribute('aria-invalid')).toBe('true')
  expect(document.activeElement).toBe(input())

  type(input(), 'b.ts')
  expect(screen.queryByRole('alert')).toBeNull()
  fireEvent.keyDown(input(), { key: 'Enter' })
  expect(onCommit).toHaveBeenLastCalledWith('b.ts')
})

test('leaving a refused name cancels instead of asking again', async () => {
  const { input, onCommit, onCancel } = mount({ onCommit: () => Promise.reject(new Error('Nope.')) })
  type(input(), 'a.ts')
  fireEvent.keyDown(input(), { key: 'Enter' })
  await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Nope.'))
  fireEvent.blur(input())
  expect(onCommit).toHaveBeenCalledTimes(1)
  expect(onCancel).toHaveBeenCalledTimes(1)
})
