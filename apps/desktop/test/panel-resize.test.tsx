import { cleanup, fireEvent, render, screen } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { PanelResize } from '@gouda/ui/kit.tsx'
import './memory-storage.ts'

beforeEach(() => {
  localStorage.clear()
  document.documentElement.removeAttribute('style')
})
afterEach(cleanup)

const sized = (el: Element, width: number) => {
  el.getBoundingClientRect = () => ({ width }) as DOMRect
}

function mount(panel: 'before' | 'after' = 'before') {
  render(() => (
    <div data-testid="row">
      <Panels panel={panel} />
    </div>
  ))
  const row = screen.getByTestId('row')
  sized(row, 1200)
  sized(screen.getByTestId('panel'), 300)
  return screen.getByRole('separator', { name: 'Resize the list' })
}

function Panels(props: { panel: 'before' | 'after' }) {
  return props.panel === 'before'
    ? <><div data-testid="panel" /><PanelResize id="list" label="Resize the list" min={200} /><div /></>
    : <><div /><PanelResize id="list" label="Resize the list" panel="after" min={200} /><div data-testid="panel" /></>
}

const shown = () => document.documentElement.style.getPropertyValue('--panel-list')
const stored = () => JSON.parse(localStorage.getItem('gouda.panels') ?? '{}').list as number | undefined

test('dragging the handle widens the panel before it as it moves, and keeps the width on release', () => {
  const handle = mount()
  fireEvent.mouseDown(handle, { clientX: 500, button: 0 })
  fireEvent.mouseMove(window, { clientX: 560 })
  expect(shown()).toBe('360px')
  expect(stored()).toBeUndefined()
  fireEvent.mouseUp(window, { clientX: 580 })
  expect(shown()).toBe('380px')
  expect(stored()).toBe(380)
  expect(handle.getAttribute('aria-valuenow')).toBe('380')
})

test('a panel after the handle widens as it is dragged left', () => {
  const handle = mount('after')
  fireEvent.mouseDown(handle, { clientX: 500, button: 0 })
  fireEvent.mouseUp(window, { clientX: 440 })
  expect(stored()).toBe(360)
})

test('a drag stops at the panel’s minimum and at the room the rest of the row keeps', () => {
  const handle = mount()
  fireEvent.mouseDown(handle, { clientX: 500, button: 0 })
  fireEvent.mouseUp(window, { clientX: 100 })
  expect(stored()).toBe(200)
  fireEvent.mouseDown(handle, { clientX: 500, button: 0 })
  fireEvent.mouseUp(window, { clientX: 2000 })
  expect(stored()).toBe(1200 - 320)
})

test('arrow keys step the width, and a double-click puts it back to the stylesheet’s', () => {
  const handle = mount()
  fireEvent.keyDown(handle, { key: 'ArrowRight' })
  expect(stored()).toBe(316)
  fireEvent.keyDown(handle, { key: 'ArrowLeft' })
  fireEvent.keyDown(handle, { key: 'ArrowLeft' })
  expect(stored()).toBe(284)
  expect(shown()).toBe('284px')

  fireEvent.dblClick(handle)
  expect(stored()).toBeUndefined()
  expect(shown()).toBe('')
  expect(handle.getAttribute('aria-valuenow')).toBeNull()
})

test('a remembered width shows as soon as the panel does', () => {
  localStorage.setItem('gouda.panels', JSON.stringify({ list: 420 }))
  const handle = mount()
  expect(shown()).toBe('420px')
  expect(handle.getAttribute('aria-valuenow')).toBe('420')
})
