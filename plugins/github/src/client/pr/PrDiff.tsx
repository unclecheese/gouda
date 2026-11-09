import { createEffect, createMemo, createSignal, For, on, Show, type JSX } from 'solid-js'
import { createStore } from 'solid-js/store'
import { Badge, EmptyState, IconButton, Spinner } from '@gouda/ui/kit.tsx'
import { DiffLines } from '@gouda/plugin-changes/client/DiffLines.tsx'
import { diffLines, type DiffLine } from '@gouda/core/diff-lines.ts'
import { expandGap, withGaps, type DiffGap, type DiffRow } from '@gouda/plugin-changes/client/model.ts'
import { OpenInEditorButton, type OpenInEditor } from '@gouda/plugin-changes/client/OpenInEditor.tsx'
import { FileCount, shownFiles, TestsToggle } from '@gouda/plugin-changes/client/TestFiles.tsx'
import type { TestFilter } from '@gouda/core/test-files.ts'
import type { PullFile } from '../../contract.ts'
import { fileStatus } from './Files.tsx'
import { createNear } from './lazy.ts'
import { lineIndex } from './Threads.tsx'
import type { Pull } from './state.ts'

/** What a caller can draw beside and under each line of one file's diff. */
export type LineExtras = { gutter?(line: DiffLine): JSX.Element; below?(line: DiffLine): JSX.Element }

type Match = { path: string; row: number }

const LINE_HEIGHT = 19

/** A file's rows: its patch with gaps, and each gap that's been expanded replaced by its lines. */
function fileRows(file: PullFile, expanded: Record<number, DiffLine[]> | undefined): DiffRow[] {
  const rows = withGaps(diffLines(file.patch ?? ''))
  if (!expanded) return rows
  return rows.flatMap((row) => (row.kind === 'gap' && expanded[row.from] ? expanded[row.from]! : [row]))
}

/**
 * The pull request's whole diff, one section per file, each drawn once it comes near the screen. While tests are hidden
 * it leaves them out, and shows them again when one is asked for.
 */
export function PrDiff(props: { pull: Pull; extras?(file: PullFile): LineExtras; onOpenInEditor?: OpenInEditor; tests?: TestFilter; heading?: JSX.Element }) {
  const [expanded, setExpanded] = createStore<Record<string, Record<number, DiffLine[]>>>({})
  const [findOpen, setFindOpen] = createSignal(false)
  const [query, setQuery] = createSignal('')
  const [current, setCurrent] = createSignal(0)
  const [forced, setForced] = createSignal<string | null>(null)
  const sections = new Map<string, HTMLElement>()
  let scroller: HTMLDivElement | undefined
  let findInput: HTMLInputElement | undefined

  const listed = createMemo(() => shownFiles(props.pull.files(), (file) => file.path, props.tests))
  const rows = createMemo(() => new Map(listed().shown.map((file) => [file.path, fileRows(file, expanded[file.path])])))
  const matches = createMemo((): Match[] => {
    const wanted = query().toLowerCase()
    if (!wanted) return []
    const found: Match[] = []
    for (const [path, list] of rows()) {
      list.forEach((row, index) => {
        if (row.kind !== 'gap' && row.kind !== 'hunk' && row.text.toLowerCase().includes(wanted)) found.push({ path, row: index })
      })
    }
    return found
  })
  const currentMatch = () => matches()[current()] ?? null

  const reveal = (path: string, row?: number) => {
    setForced(path)
    queueMicrotask(() => {
      const section = sections.get(path)
      const target = row == null ? section : section?.querySelector(`[data-row="${row}"]`)
      target?.scrollIntoView?.({ block: row == null ? 'start' : 'center' })
    })
  }
  const step = (by: number) => {
    const total = matches().length
    if (!total) return
    setCurrent((current() + by + total) % total)
    const match = currentMatch()
    if (match) reveal(match.path, match.row)
  }
  createEffect(on(query, () => {
    setCurrent(0)
    const match = currentMatch()
    if (match) reveal(match.path, match.row)
  }, { defer: true }))
  createEffect(on(props.pull.fileRequest, (request) => {
    if (!request) return
    if (props.tests && !props.tests.shown() && props.tests.isTest(request.path)) props.tests.show(true)
    const row = request.line ? lineIndex(rows().get(request.path) ?? [], request.line.side, request.line.number) : -1
    reveal(request.path, row >= 0 ? row : undefined)
  }, { defer: true }))

  const openFind = () => {
    setFindOpen(true)
    queueMicrotask(() => findInput?.focus())
  }
  const onKey = (event: KeyboardEvent) => {
    if (event.metaKey && event.key === 'f') {
      event.preventDefault()
      openFind()
    }
  }

  const expand = async (file: PullFile, gap: DiffGap) => {
    if (!file.sha) return
    try {
      const { text } = await props.pull.api.get<{ text: string }>(`/v1/github/repos/${props.pull.repo}/blobs/${file.sha}`)
      setExpanded(file.path, { ...expanded[file.path], [gap.from]: expandGap(gap, text) })
    } catch (error) {
      props.pull.setActionFailure(error)
    }
  }

  return (
    <div class="pr-diff" onKeyDown={onKey} tabIndex={-1}>
      <div class="pr-diff-bar">
        <span class="pr-diff-title">
          {props.heading ?? <span class="g-label">Diff</span>}
          <Show when={props.pull.files().length}>
            <FileCount shown={listed().shown.length} hidden={listed().hidden} />
          </Show>
        </span>
        <span class="pr-diff-tools">
          <Show when={props.tests}>{(tests) => <TestsToggle tests={tests()} />}</Show>
          <Show when={findOpen()} fallback={<IconButton icon="search" title="Find in diff" size={13} onClick={openFind} />}>
            <div class="pr-find">
              <input
                ref={findInput}
                class="g-input pr-find-input"
                placeholder="Find in diff"
                aria-label="Find in diff"
                value={query()}
                onInput={(e) => setQuery(e.currentTarget.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') step(e.shiftKey ? -1 : 1)
                  if (e.key === 'Escape') {
                    setFindOpen(false)
                    setQuery('')
                  }
                }}
              />
              <span class="pr-find-count">{query() ? (matches().length ? `${current() + 1} of ${matches().length}` : 'No matches') : ''}</span>
              <IconButton icon="chevron-up" title="Previous match" size={13} disabled={!matches().length} onClick={() => step(-1)} />
              <IconButton icon="chevron-down" title="Next match" size={13} disabled={!matches().length} onClick={() => step(1)} />
              <IconButton icon="x" title="Close find" size={13} onClick={() => { setFindOpen(false); setQuery('') }} />
            </div>
          </Show>
        </span>
      </div>
      <Show when={props.pull.files().length} fallback={props.pull.filesLoading() ? <div class="pr-loading"><Spinner /></div> : <EmptyState icon="changes" title="No changed files" />}>
        <Show when={listed().shown.length} fallback={<EmptyState icon="changes" title="Only tests changed" body="Show tests to see them." />}>
          <div class="pr-diff-scroll" ref={scroller}>
            <For each={listed().shown}>
              {(file) => (
                <FileDiff
                  file={file}
                  rows={rows().get(file.path) ?? []}
                  force={forced() === file.path}
                  find={query()}
                  current={currentMatch()?.path === file.path ? currentMatch()!.row : null}
                  root={() => scroller}
                  extras={props.extras?.(file)}
                  onExpand={(gap) => void expand(file, gap)}
                  onOpen={props.onOpenInEditor && ((line) => props.onOpenInEditor?.(file.path, line, props.pull.pull()?.headSha ?? undefined))}
                  ref={(el) => sections.set(file.path, el)}
                />
              )}
            </For>
          </div>
        </Show>
      </Show>
    </div>
  )
}

function FileDiff(props: {
  file: PullFile
  rows: DiffRow[]
  force: boolean
  find: string
  current: number | null
  root(): HTMLElement | undefined
  extras?: LineExtras
  onExpand(gap: DiffGap): void
  onOpen?(line?: number): void
  ref(el: HTMLElement): void
}) {
  let section: HTMLElement | undefined
  const near = createNear(() => section, props.root)
  const status = () => fileStatus(props.file.status)
  const removed = () => status().letter === 'D'
  return (
    <section
      class="pr-diff-file"
      aria-label={props.file.path}
      ref={(el) => {
        section = el
        props.ref(el)
      }}
    >
      <div class="pr-diff-file-head">
        <Badge tone={status().tone}>{status().letter}</Badge>
        <span class="pr-diff-path">{props.file.path}</span>
        <span class="pr-stat"><span class="add">+{props.file.additions ?? 0}</span> <span class="del">−{props.file.deletions ?? 0}</span></span>
        <OpenInEditorButton rows={props.rows} deleted={removed()} onOpen={props.onOpen} />
      </div>
      <Show
        when={near() || props.force}
        fallback={<div class="pr-diff-placeholder" style={{ height: `${Math.max(1, props.rows.length) * LINE_HEIGHT}px` }} />}
      >
        <Show when={props.file.patch != null} fallback={<div class="diff-empty">No textual diff to show.</div>}>
          <div class="diff-body pr-diff-body">
            <DiffLines
              rows={props.rows}
              path={props.file.path}
              find={props.find}
              current={props.current}
              onExpand={props.file.sha ? props.onExpand : undefined}
              onOpen={removed() ? undefined : props.onOpen}
              gutter={props.extras?.gutter}
              below={props.extras?.below}
            />
          </div>
        </Show>
      </Show>
    </section>
  )
}
