import { createMemo, Show } from 'solid-js'
import { Alert, Avatar, Badge, Button, Chip, Facts, StatusDot, type Fact } from '@gouda/ui/kit.tsx'
import { avatarUrl, checksState, checksSummary, CHECKS_TONE, relativeAge } from './model.ts'
import type { Pull } from './state.ts'

const STATE_WORD: Record<string, string> = { open: 'Open', draft: 'Draft', closed: 'Closed', merged: 'Merged' }

/** What the pull request is, where it stands, and the verbs that change that. */
export function Overview(props: { pull: Pull; onReconnect(): void }) {
  const pull = () => props.pull.pull()
  const state = () => (pull()?.draft ? 'draft' : pull()?.state ?? 'open')
  const stateTone = () => (state() === 'open' ? 'ok' : state() === 'draft' ? 'neutral' : 'accent')

  const reviewFact = () => {
    const decision = props.pull.reviewDecision()
    if (decision.state === 'none') return <span class="muted">No reviews</span>
    const changes = decision.state === 'changes-requested'
    return (
      <Badge tone={changes ? 'danger' : 'ok'} title={`${changes ? 'Changes requested by' : 'Approved by'} ${decision.reviewers.join(', ')}`}>
        {changes ? 'Changes requested' : 'Approved'}
      </Badge>
    )
  }
  const checksFact = () => {
    const checks = props.pull.detail()?.checks ?? []
    if (!checks.length) return <span class="muted">No checks</span>
    const tone = CHECKS_TONE[checksState(checks)]
    return (
      <>
        <StatusDot tone={tone === 'mixed' ? 'danger' : tone} mixed={tone === 'mixed'} />
        <span>{checksSummary(checks)}</span>
      </>
    )
  }
  const facts = createMemo((): Fact[] => {
    const p = pull()
    const age = relativeAge(p?.updatedAt ?? null)
    return [
      { label: 'State', value: <Badge tone={stateTone()}>{STATE_WORD[state()] ?? state()}</Badge> },
      ...(p?.author ? [{ label: 'Author', value: <Chip leading={<Avatar src={avatarUrl(p.author)} alt="" />}>{p.author}</Chip> }] : []),
      {
        label: 'Branch',
        wide: true,
        value: (
          <>
            <Chip title={p?.headRef ?? 'head'}>{p?.headRef ?? 'head'}</Chip>
            <span class="muted">→</span>
            <Chip title={p?.baseRef ?? 'base'}>{p?.baseRef ?? 'base'}</Chip>
          </>
        ),
      },
      { label: 'Review', value: reviewFact() },
      { label: 'Checks', value: checksFact() },
      ...(age ? [{ label: 'Updated', value: <span>{age}</span> }] : []),
    ]
  })

  return (
    <div class="pr-overview">
      <div class="pr-heading">
        <span class="pr-eyebrow">#{props.pull.number}</span>
        <h2 class="pr-title">{pull()?.title}</h2>
      </div>
      <Facts items={facts()} />
      <Show when={props.pull.actionError()}>
        {(text) => (
          <Alert actions={props.pull.actionNeedsReconnect() ? <Button onClick={() => props.onReconnect()}>Reconnect GitHub</Button> : undefined}>
            {text()}
          </Alert>
        )}
      </Show>
    </div>
  )
}
