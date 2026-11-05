import { createSignal, Match, Show, Switch, type JSX } from 'solid-js'
import { Alert, Button, Dialog, EmptyState, Field, Kbd, Spinner } from '@gouda/ui/kit.tsx'
import { GUIDE_FOCUS_MAX_CHARS, type GuideView } from '../../../guide/model.ts'
import type { GitHubApi } from '../../api.ts'
import { GuidePath, type ShowInDiff } from './GuidePath.tsx'
import { createGuide } from './state.ts'
import './guide.css'

const ABOUT = 'Claude reads the change and lays it out as a path to review: where it starts, core changes first, with notes on the lines worth stopping at. Every hunk is on one page, so nothing is left out.'

/** The pull request's Guide tab: its worktree's review guide, written on request. `switcher` is the Diff | Guide control, drawn in the bar. */
export function GuideTab(props: { api: GitHubApi; worktreeId: string; switcher: JSX.Element; onShowInDiff: ShowInDiff; onOpenSession?(sessionId: string): void }) {
  const guide = createGuide(props.api, props.worktreeId)
  const [asking, setAsking] = createSignal(false)
  const stored = () => guide.view()?.guide ?? null
  const status = () => stored()?.status ?? null
  const generate = async (focus?: string) => {
    setAsking(false)
    await guide.generate(focus)
  }

  return (
    <div class="guide">
      <div class="pr-diff-bar">
        <span class="pr-diff-title">{props.switcher}</span>
        <span class="pr-diff-tools">
          <Show when={status() === 'generating'}>
            <Show when={stored()?.sessionId && props.onOpenSession}>
              <Button variant="quiet" onClick={() => props.onOpenSession?.(stored()!.sessionId!)}>Watch Claude</Button>
            </Show>
            <Button disabled={guide.busy()} onClick={() => void guide.stop()}>Stop</Button>
          </Show>
          <Show when={status() === 'ready' || status() === 'failed'}>
            <Button icon="refresh" disabled={guide.busy()} onClick={() => setAsking(true)}>Regenerate…</Button>
          </Show>
        </span>
      </div>
      <Show when={guide.failure()}>{(text) => <div class="guide-alert"><Alert>{text()}</Alert></div>}</Show>
      <Switch>
        <Match when={!guide.view()}>
          <div class="pr-loading"><Spinner /></div>
        </Match>
        <Match when={!stored()}>
          <EmptyState icon="agent" title="No review guide yet" body={ABOUT} action={<Button variant="filled" disabled={guide.busy()} onClick={() => setAsking(true)}>Write a guide…</Button>} />
        </Match>
        <Match when={status() === 'generating'}>
          <EmptyState icon="agent" title="Claude is writing the guide…" body="It reads the whole change first, so a large one takes a few minutes." action={<Spinner />} />
        </Match>
        <Match when={status() === 'failed'}>
          <EmptyState icon="alert" title="Couldn't write the guide" body={stored()!.error ?? undefined} action={<Button disabled={guide.busy()} onClick={() => setAsking(true)}>Try again…</Button>} />
        </Match>
        <Match when={status() === 'ready' && stored()!.guide}>
          {(ready) => (
            <Show when={`${props.worktreeId}:${stored()!.createdAt}`} keyed>
              {(place) => (
                <GuidePath
                  guide={ready()}
                  progress={stored()!.progress}
                  place={place}
                  costUsd={stored()!.costUsd}
                  notices={<Notices view={guide.view()!} onRegenerate={() => setAsking(true)} />}
                  onShowInDiff={props.onShowInDiff}
                  onMark={guide.mark}
                />
              )}
            </Show>
          )}
        </Match>
      </Switch>
      <Show when={asking()}>
        <GenerateDialog again={!!stored()} onClose={() => setAsking(false)} onGenerate={(focus) => void generate(focus)} />
      </Show>
    </div>
  )
}

function Notices(props: { view: GuideView; onRegenerate(): void }) {
  return (
    <Switch>
      <Match when={props.view.stale}>
        <Alert tone="warn" actions={<Button onClick={() => props.onRegenerate()}>Regenerate…</Button>}>
          New commits have landed since this guide was written, so it may not cover all of the change.
        </Alert>
      </Match>
      <Match when={!props.view.matchesPull && props.view.pull?.headSha}>
        <Alert tone="warn">
          The pull request on GitHub is at a different commit from the one this guide covers, so Show in diff may land on other lines. Push, or pull, then regenerate.
        </Alert>
      </Match>
    </Switch>
  )
}

function GenerateDialog(props: { again: boolean; onClose(): void; onGenerate(focus?: string): void }) {
  const [focus, setFocus] = createSignal('')
  const submit = () => props.onGenerate(focus().trim() || undefined)
  return (
    <Dialog
      title={props.again ? 'Regenerate the review guide' : 'Write a review guide'}
      onClose={() => props.onClose()}
      width={520}
      footer={
        <>
          <Button onClick={() => props.onClose()}>Cancel</Button>
          <Button variant="filled" onClick={submit}>{props.again ? 'Regenerate' : 'Write guide'}</Button>
        </>
      }
    >
      <p class="guide-dialog-about">{ABOUT}{props.again ? ' A new guide starts your progress again.' : ''}</p>
      <Field label="Focus (optional)" hint={<><Kbd>⌘⏎</Kbd> to start</>}>
        <textarea
          ref={(el) => requestAnimationFrame(() => el.focus())}
          class="g-input guide-focus"
          aria-label="Focus"
          rows={4}
          maxLength={GUIDE_FOCUS_MAX_CHARS}
          placeholder="Anything the guide should pay attention to, such as a part you know least."
          value={focus()}
          onInput={(e) => setFocus(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key !== 'Enter' || !(e.metaKey || e.ctrlKey)) return
            e.preventDefault()
            submit()
          }}
        />
      </Field>
    </Dialog>
  )
}
