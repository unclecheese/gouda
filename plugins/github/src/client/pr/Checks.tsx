import { createMemo, createResource, createSignal, For, Show } from 'solid-js'
import { Button, Dialog, EmptyState, Fold, Spinner, StatusDot } from '@gouda/ui/kit.tsx'
import type { Check, RunJob } from '../../contract.ts'
import { checkStatusTone, checkStatusWord, FAILED_STATUSES, splitJobLog } from './model.ts'
import type { Pull } from './state.ts'

type OpenCheck = { runId: number; name: string; url: string | null }

/** Every check with its dot and status word. A failed check with a run can be re-run, and a check with a run opens its job. */
export function Checks(props: { pull: Pull; onOpen(url: string): void }) {
  const [open, setOpen] = createSignal<OpenCheck | null>(null)
  const [rerun, setRerun] = createSignal(new Set<number>())
  const checks = () => props.pull.detail()?.checks ?? []
  const actions = `/v1/github/repos/${props.pull.repo}/actions`
  const failed = (check: Check) => FAILED_STATUSES.has((check.status ?? '').toLowerCase())

  const trigger = (runId: number) => {
    setRerun((current) => new Set([...current, runId]))
    props.pull.api.post(`${actions}/runs/${runId}/rerun`).catch((error) => {
      setRerun((current) => new Set([...current].filter((id) => id !== runId)))
      props.pull.setActionFailure(error)
    })
  }

  return (
    <div class="pr-rows" aria-label="Checks">
      <For each={checks()}>
        {(check) => (
          <div class="pr-check">
            <button
              type="button"
              class="pr-row"
              disabled={check.runId == null}
              onClick={() => check.runId != null && setOpen({ runId: check.runId, name: check.name, url: check.url })}
            >
              <StatusDot tone={checkStatusTone(check.status)} />
              <span class="pr-row-text">{check.name}</span>
              <span class="muted">{checkStatusWord(check.status)}</span>
            </button>
            <Show when={failed(check) && check.runId != null}>
              <Button variant="quiet" disabled={rerun().has(check.runId!)} onClick={() => trigger(check.runId!)}>
                {rerun().has(check.runId!) ? 'Re-run queued' : 'Re-run'}
              </Button>
            </Show>
          </div>
        )}
      </For>
      <Show when={open()}>
        {(check) => <JobView pull={props.pull} check={check()} onClose={() => setOpen(null)} onOpen={props.onOpen} />}
      </Show>
    </div>
  )
}

/** One job's steps, GitHub Actions style: failed steps open, each step's log cut from the one log fetch. */
function JobView(props: { pull: Pull; check: OpenCheck; onClose(): void; onOpen(url: string): void }) {
  const actions = `/v1/github/repos/${props.pull.repo}/actions`
  const [jobs] = createResource(() => props.pull.api.get<{ jobs: RunJob[] }>(`${actions}/runs/${props.check.runId}/jobs`).catch(() => null))
  const job = createMemo(() => {
    const list = jobs()?.jobs ?? []
    return list.find((candidate) => candidate.name === props.check.name) ?? list[0] ?? null
  })
  const isFailed = (status: string | null) => FAILED_STATUSES.has((status ?? '').toLowerCase())
  const [wanted, setWanted] = createSignal(false)
  const [log] = createResource(
    () => {
      const current = job()
      return current && (wanted() || current.steps.some((s) => isFailed(s.conclusion))) ? current.id : false
    },
    (id) => props.pull.api.get<{ text: string }>(`${actions}/jobs/${id}/logs`).catch(() => ({ text: '' })),
  )
  const split = createMemo(() => (log() ? splitJobLog(log()!.text, job()?.steps ?? []) : null))
  const stepLog = (step: number) => {
    const sliced = split()
    return sliced ? sliced.byStep.get(step) ?? sliced.full : ''
  }

  return (
    <Dialog
      title={job()?.name ?? props.check.name}
      width={760}
      onClose={() => props.onClose()}
      footer={
        <>
          <Button variant="quiet" onClick={() => props.onClose()}>Close</Button>
          <Show when={props.check.url}>{(url) => <Button variant="filled" onClick={() => props.onOpen(url())}>Open on GitHub</Button>}</Show>
        </>
      }
    >
      <Show when={!jobs.loading} fallback={<div class="pr-loading"><Spinner /> Loading steps…</div>}>
        <Show when={job()?.steps.length} fallback={<EmptyState icon="alert" title={jobs() ? 'This run has no steps.' : "Couldn't load this run's steps."} />}>
          <div class="pr-steps">
            <For each={job()!.steps}>
              {(step) => {
                const status = () => (step.conclusion ?? step.status ?? '').toLowerCase()
                return (
                  <Fold
                    title={step.name}
                    defaultOpen={isFailed(step.conclusion)}
                    onToggle={(next) => next && setWanted(true)}
                    leading={<StatusDot tone={checkStatusTone(status())} title={checkStatusWord(status())} />}
                  >
                    <Show when={!log.loading} fallback={<span class="muted">Loading log…</span>}>
                      <pre class="pr-log" aria-label={`${step.name} log`}>{stepLog(step.number)}</pre>
                    </Show>
                  </Fold>
                )
              }}
            </For>
          </div>
        </Show>
      </Show>
    </Dialog>
  )
}
