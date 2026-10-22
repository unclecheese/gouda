import { Show } from 'solid-js'
import type { TestFilter } from '@gouda/core/test-files.ts'
import { Chip } from '@gouda/ui/kit.tsx'
import './changes.css'

const counted = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`

/** The files a diff lists, leaving out tests while they're hidden, and how many it left out. */
export function shownFiles<T>(files: readonly T[], path: (file: T) => string, tests: TestFilter | undefined): { shown: T[]; hidden: number } {
  if (!tests || tests.shown()) return { shown: [...files], hidden: 0 }
  const shown = files.filter((file) => !tests.isTest(path(file)))
  return { shown, hidden: files.length - shown.length }
}

/** How many files a diff lists, and how many tests it's hiding. */
export function FileCount(props: { shown: number; hidden: number }) {
  return (
    <span class="diff-file-count">
      {counted(props.shown, 'file')}
      <Show when={props.hidden}>
        <span class="diff-file-hidden"> · {counted(props.hidden, 'test')} hidden</span>
      </Show>
    </span>
  )
}

/** Shows or hides test files, in every diff at once. */
export function TestsToggle(props: { tests: TestFilter }) {
  return (
    <Chip selected={props.tests.shown()} title={props.tests.shown() ? 'Hide test files' : 'Show test files'} onClick={() => props.tests.show(!props.tests.shown())}>
      tests
    </Chip>
  )
}
