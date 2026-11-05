import { Show, type JSX } from 'solid-js'
import { EmptyState, PanelResize } from '@gouda/ui/kit.tsx'
import { PullRequestView, type PullRequestViewProps } from '../pr/PullRequestView.tsx'
import { PullList, type PullListProps } from './PullList.tsx'

/**
 * The GitHub section: the project's PR list beside the pull request picked from it. `archiveFor`, `resolveFor` and
 * `guideFor` give what archives a pull's worktree, what takes its base in there and its review guide, when it has one,
 * and `linkedIssues` the issues a pull points at.
 */
export function GitHubSection(props: PullListProps & Pick<PullRequestViewProps, 'onOpen' | 'onOpenInEditor' | 'tests'> & {
  archiveFor?(number: number): (() => void) | undefined
  resolveFor?(number: number): PullRequestViewProps['onResolve']
  /** The review guide of the pull's worktree, when it has one. */
  guideFor?(number: number): PullRequestViewProps['guide']
  linkedIssues?(number: number, body: () => string | null): JSX.Element
}) {
  return (
    <div class="gh-section">
      <PullList {...props} />
      <PanelResize id="github-list" label="Resize the pull request list" min={260} />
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
              onResolve={props.resolveFor?.(number)}
              guide={props.guideFor?.(number)}
              linkedIssues={props.linkedIssues && ((body) => props.linkedIssues!(number, body))}
              tests={props.tests}
            />
          )}
        </Show>
      </div>
    </div>
  )
}
