import { For, Show } from 'solid-js'
import { Alert, Badge, type Tone } from '@gouda/ui/kit.tsx'
import type { FilesCompleteness, PullFile } from '../../contract.ts'
import type { Pull } from './state.ts'

const STATUS: Record<string, { letter: string; tone: Tone }> = {
  added: { letter: 'A', tone: 'ok' },
  removed: { letter: 'D', tone: 'danger' },
  renamed: { letter: 'R', tone: 'warn' },
  copied: { letter: 'C', tone: 'neutral' },
}

export const fileStatus = (status: string | null) => STATUS[(status ?? '').toLowerCase()] ?? { letter: 'M', tone: 'warn' as Tone }

/** What to say when GitHub's limit cut the file list short. Null when it's complete. */
export function incompleteFilesMessage(completeness: FilesCompleteness | null): string | null {
  if (!completeness || completeness.kind === 'complete') return null
  const received = completeness.received.toLocaleString('en-US')
  if (completeness.reportedTotal != null) {
    return `GitHub sent ${received} of ${completeness.reportedTotal.toLocaleString('en-US')} changed files, which is the most it sends for one pull request.`
  }
  return `GitHub might have more changed files than the ${received} it sent.`
}

/** The changed files: Viewed, status letter, path and line counts. Clicking one shows it in the diff. */
export function Files(props: { pull: Pull; files: PullFile[] }) {
  return (
    <>
      <Show when={incompleteFilesMessage(props.pull.filesCompleteness())}>{(message) => <Alert tone="warn">{message()}</Alert>}</Show>
      <Show when={props.pull.files().length} fallback={<span class="muted">{props.pull.filesLoading() ? 'Loading…' : 'No changed files'}</span>}>
        <div class="pr-rows" aria-label="Changed files">
          <For each={props.files}>
            {(file) => (
              <div class="pr-file" data-viewed={file.viewed ? '' : undefined}>
                <input
                  type="checkbox"
                  class="pr-viewed"
                  title="Viewed"
                  aria-label={`Mark ${file.path} viewed`}
                  checked={file.viewed}
                  onChange={(e) => props.pull.setViewed(file.path, e.currentTarget.checked)}
                />
                <button type="button" class="pr-row" title={file.path} onClick={() => props.pull.openFile(file.path)}>
                  <Badge tone={fileStatus(file.status).tone}>{fileStatus(file.status).letter}</Badge>
                  <span class="pr-row-text pr-file-path">{file.path}</span>
                  <span class="pr-stat"><span class="add">+{file.additions ?? 0}</span> <span class="del">−{file.deletions ?? 0}</span></span>
                </button>
              </div>
            )}
          </For>
        </div>
      </Show>
    </>
  )
}
