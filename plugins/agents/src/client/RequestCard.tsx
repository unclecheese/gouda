import { createSignal, For, onCleanup, onMount, Show } from 'solid-js'
import type { RequestResolution } from '../contract/events.ts'
import type { RequestEvent } from './model.ts'

/**
 * The needs-input card. Number keys pick an answer while it's the live request, unless focus is in
 * a text field. A form with several questions answers each in turn.
 */
export function RequestCard(props: { request: RequestEvent; live: boolean; onAnswer(resolution: RequestResolution): void; onTypeInstead?(): void }) {
  const questions = () => props.request.questions ?? []
  const [step, setStep] = createSignal(0)
  const [answers, setAnswers] = createSignal<Record<string, string>>({})
  const question = () => questions()[step()]

  type Choice = { label: string; pick(): void; other?: boolean }
  const choices = (): Choice[] => {
    const q = question()
    if (q) {
      const options: Choice[] = (q.options ?? []).map((o) => ({ label: o.label, pick: () => answer(q.id, o.label) }))
      return [...options, ...(props.onTypeInstead ? [{ label: 'Type something else…', pick: () => props.onTypeInstead!(), other: true }] : [])]
    }
    return (props.request.options ?? []).map((o) => ({ label: o.label, pick: () => props.onAnswer({ optionId: o.id }) }))
  }

  const answer = (id: string, label: string) => {
    const next = { ...answers(), [id]: label }
    setAnswers(next)
    if (step() + 1 < questions().length) setStep(step() + 1)
    else props.onAnswer({ answers: next })
  }

  const onKey = (event: KeyboardEvent) => {
    if (!props.live || event.metaKey || event.ctrlKey || event.altKey) return
    const target = event.target as HTMLElement | null
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return
    const n = Number(event.key)
    if (!Number.isInteger(n) || n < 1) return
    const choice = choices()[n - 1]
    if (choice) {
      event.preventDefault()
      choice.pick()
    }
  }
  onMount(() => window.addEventListener('keydown', onKey))
  onCleanup(() => window.removeEventListener('keydown', onKey))

  return (
    <div class="needs-input" role="group" aria-label="Needs input">
      <div class="needs-input-label"><span class="dot" />needs input</div>
      <div class="needs-input-title">{question()?.prompt ?? props.request.title}</div>
      <Show when={question()?.header || (!question() && props.request.detail)}>
        <div class="needs-input-detail">{question()?.header ?? props.request.detail}</div>
      </Show>
      <div class="answers">
        <For each={choices()}>
          {(choice, i) => (
            <button type="button" class="answer" data-other={choice.other ? '' : undefined} onClick={() => choice.pick()}>
              <span class="n">{i() + 1}</span>
              {choice.label}
              <Show when={!choice.other}><span class="arrow">→</span></Show>
            </button>
          )}
        </For>
      </div>
    </div>
  )
}

export function resolutionLabel(request: RequestEvent): string {
  const r = request.resolution as Record<string, unknown> | undefined
  if (!r || r.cancelled) return 'cancelled'
  if (typeof r.optionId === 'string') return request.options?.find((o) => o.id === r.optionId)?.label ?? r.optionId
  if (r.answers && typeof r.answers === 'object') return Object.values(r.answers as Record<string, unknown>).flat().join(', ')
  return 'answered'
}
