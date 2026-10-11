import { Show } from 'solid-js'
import { EmptyState } from '@gouda/ui/kit.tsx'
import { PullRequestView, type PullRequestViewProps } from '../pr/PullRequestView.tsx'
import { PullList, type PullListProps } from './PullList.tsx'

/**
 * The GitHub section: the project's PR list beside the pull request picked from it. `archiveFor` gives what archives
 * a pull's worktree, when it has one.
 */
export function GitHubSection(props: PullListProps & Pick<PullRequestViewProps, 'onOpen' | 'onOpenInEditor'> & { archiveFor?(number: number): (() => void) | undefined }) {
  return (
    <div class="gh-section">
      <PullList {...props} />
      <div class="gh-section-pull">
        <Show when={props.selected} keyed fallback={<EmptyState icon="pr" title="No pull request open" body="Pick a pull request to read it here." />}>
          {(number) => (
            <PullRequestView
              api={props.api}
              repo={props.repo}
              number={number}
              onOpen={props.onOpen}
              onReconnect={props.onReconnect}
              onOpenInEditor={props.onOpenInEditor}
              onArchive={props.archiveFor?.(number)}
            />
          )}
        </Show>
      </div>
    </div>
  )
}
