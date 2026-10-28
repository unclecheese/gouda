import { createSignal, onCleanup } from 'solid-js'
import type { HomeModel } from '../state/home.ts'
import { Housekeeping } from './home/Housekeeping.tsx'
import { Inbox } from './home/Inbox.tsx'
import { InFlight } from './home/InFlight.tsx'
import { Launchpad } from './home/Launchpad.tsx'
import { Lists } from './home/Lists.tsx'
import { UsagePanel } from './home/Usage.tsx'
import { WorkflowsPanel } from './home/Workflows.tsx'
import './home.css'

const today = () => {
  const now = new Date()
  return `${now.toLocaleDateString('en-NZ', { weekday: 'long' })} ${now.getDate()} ${now.toLocaleDateString('en-NZ', { month: 'long' })}`
}

/** Home: what needs you across every project, what's running, and a place to start the next task. */
export function Home(props: { model: HomeModel }) {
  const [date, setDate] = createSignal(today())
  const timer = setInterval(() => setDate(today()), 60_000)
  onCleanup(() => clearInterval(timer))
  return (
    <main class="home" aria-label="Home">
      <header class="home-head">
        <h1>Home</h1>
        <kbd class="home-key">⌘0</kbd>
        <span class="home-date">{date()}</span>
      </header>
      <div class="home-scroll">
        <div class="home-grid">
          <div class="home-main">
            <Inbox model={props.model} />
            <InFlight model={props.model} />
            <Launchpad />
            <Lists model={props.model} />
          </div>
          <aside class="home-side">
            <UsagePanel />
            <WorkflowsPanel model={props.model} />
            <Housekeeping model={props.model} />
          </aside>
        </div>
      </div>
    </main>
  )
}
