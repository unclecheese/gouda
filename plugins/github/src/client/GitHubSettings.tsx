import { createResource, createSignal, onCleanup, Show } from 'solid-js'
import { Button, Spinner } from '@gouda/ui/kit.tsx'
import type { DevicePoll, DeviceStart, GitHubAccount } from '../contract.ts'
import type { GitHubApi } from './api.ts'
import './github.css'

type Flow = { start: DeviceStart; message?: string }

const signedOut = (account: GitHubAccount) =>
  !account.connected && account.signedOutAt != null
    ? `GitHub turned down Gouda's sign-in on ${new Date(account.signedOutAt).toLocaleString()}, so Gouda signed out. Pull requests won't refresh until you connect again.`
    : 'Connect to link worktrees to their pull requests.'

export function GitHubSettings(props: { api: GitHubApi; onOpen(url: string): void; onError(error: unknown): void }) {
  const [account, { mutate }] = createResource(() => props.api.get<GitHubAccount>('/v1/github/account'))
  const [flow, setFlow] = createSignal<Flow | null>(null)
  const [ended, setEnded] = createSignal<string | null>(null)
  let timer: ReturnType<typeof setTimeout> | undefined
  let cancelled = false

  onCleanup(props.api.on('github:account', (next: GitHubAccount) => mutate(next)))
  onCleanup(() => {
    cancelled = true
    clearTimeout(timer)
  })

  const poll = (start: DeviceStart, interval: number, deadline: number) => {
    timer = setTimeout(async () => {
      if (cancelled || flow()?.start !== start) return
      if (Date.now() > deadline) return finish('That code expired. Try again.')
      try {
        const result = await props.api.post<DevicePoll>('/v1/github/device/poll', { deviceCode: start.deviceCode })
        if (result.status === 'connected') {
          mutate(result.account)
          return finish(null)
        }
        if (result.status === 'denied') return finish('GitHub access was denied.')
        if (result.status === 'expired') return finish('That code expired. Try again.')
        poll(start, result.status === 'pending' && result.slowDown ? interval + 5 : interval, deadline)
      } catch (error) {
        finish(null)
        props.onError(error)
      }
    }, interval * 1000)
  }

  const finish = (message: string | null) => {
    setFlow(null)
    setEnded(message)
  }

  const connect = async () => {
    setEnded(null)
    try {
      const start = await props.api.post<DeviceStart>('/v1/github/device/start')
      setFlow({ start })
      void navigator.clipboard?.writeText(start.userCode).catch(() => {})
      props.onOpen(start.verificationUri)
      poll(start, Math.max(start.interval, 5), Date.now() + start.expiresIn * 1000)
    } catch (error) {
      props.onError(error)
    }
  }

  const disconnect = async () => {
    try {
      await props.api.del('/v1/github/account')
      mutate({ connected: false })
    } catch (error) {
      props.onError(error)
    }
  }

  return (
    <div class="gh-settings">
      <Show when={account()} fallback={<Spinner />}>
        {(acc) => (
          <Show
            when={acc().connected ? (acc() as Extract<GitHubAccount, { connected: true }>) : null}
            fallback={
              <Show
                when={flow()}
                fallback={
                  <div class="gh-row">
                    <span class="gh-text">{signedOut(acc())}</span>
                    <Button variant="outline" icon="github" onClick={() => void connect()}>connect github</Button>
                  </div>
                }
              >
                {(f) => (
                  <div class="gh-device">
                    <span class="gh-text">Enter this code on GitHub. It's on your clipboard.</span>
                    <div class="gh-row">
                      <span class="gh-code" aria-label="Device code">{f().start.userCode}</span>
                      <Button variant="outline" icon="external-link" onClick={() => props.onOpen(f().start.verificationUri)}>open github</Button>
                      <span class="gh-waiting"><Spinner /> waiting</span>
                      <Button variant="quiet" onClick={() => finish(null)}>cancel</Button>
                    </div>
                  </div>
                )}
              </Show>
            }
          >
            {(connected) => (
              <div class="gh-row">
                <Show when={connected().avatarUrl}>{(url) => <img class="gh-avatar" src={url()} alt="" />}</Show>
                <span class="gh-login">{connected().login}</span>
                <span class="gh-text">connected</span>
                <Button variant="quiet" onClick={() => void disconnect()}>disconnect</Button>
              </div>
            )}
          </Show>
        )}
      </Show>
      <Show when={ended()}><span class="g-field-error">{ended()}</span></Show>
    </div>
  )
}
