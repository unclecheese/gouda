import { createMemo, createSignal, For, Show } from 'solid-js'
import type { MeasuredBranch, StackMeasureRun } from '../../contract.ts'
import { movesOf, rounded, signed, type Move } from '../../measure.ts'

const WIDTH = 600
const LEFT = 44
const RIGHT = 8
const TOP = 22
const PLOT = 180
const AXIS = 36
const BAR = 24
const RADIUS = 4
const CHAR = 6.4

/** About four round ticks from 0 to past `max`: steps of 1, 2, 2.5 or 5 times a power of ten. */
function ticksTo(max: number): number[] {
  if (max <= 0) return [0, 1]
  const rough = max / 4
  const power = 10 ** Math.floor(Math.log10(rough))
  const step = [1, 2, 2.5, 5, 10].map((n) => n * power).find((n) => n >= rough)!
  const ticks = [0]
  while (ticks.at(-1)! < max) ticks.push(Number((ticks.at(-1)! + step).toPrecision(12)))
  return ticks
}

const compact = (value: number) => (Math.abs(value) >= 1000 ? `${rounded(value / 1000)}K` : String(rounded(value)))

/** A column rising from the baseline with its top corners rounded. */
function column(x: number, top: number, base: number): string {
  const r = Math.min(RADIUS, (base - top) / 2, BAR / 2)
  const right = x + BAR
  return `M${x},${base}V${top + r}Q${x},${top} ${x + r},${top}H${right - r}Q${right},${top} ${right},${top + r}V${base}Z`
}

/** A label cut to fit `width`, ending in an ellipsis when it was cut. */
const fit = (text: string, width: number) => {
  const room = Math.max(3, Math.floor(width / CHAR))
  return text.length > room ? `${text.slice(0, room - 1)}…` : text
}

const nameOf = (branch: MeasuredBranch) => (branch.pr == null ? branch.branch : `#${branch.pr}`)
const withUnit = (value: number, unit: string) => `${rounded(value)}${unit ? ` ${unit}` : ''}`

/**
 * A run's medians as columns, bottom of the stack first, each with its samples' range. The branch that moved most from
 * the one below is picked out in the accent and labelled with its move. A table below gives every number, and why a
 * branch wasn't measured.
 */
export function MeasureChart(props: { run: StackMeasureRun }) {
  const [hovered, setHovered] = createSignal<number | null>(null)
  const shape = createMemo(() => {
    const { branches, unit } = props.run
    const { moves, biggest } = movesOf(props.run)
    const tops = branches.flatMap((branch) => (branch.samples.length ? [Math.max(...branch.samples)] : []))
    const ticks = ticksTo(Math.max(0, ...tops))
    const max = ticks.at(-1)!
    const y = (value: number) => TOP + PLOT - (value / max) * PLOT
    const slot = (WIDTH - LEFT - RIGHT) / Math.max(1, branches.length)
    const columns = branches.map((branch, i) => {
      const move = moves.find((each) => each.branch === branch) ?? null
      const center = LEFT + slot * (i + 0.5)
      const low = branch.samples.length ? Math.min(...branch.samples) : null
      const high = branch.samples.length ? Math.max(...branch.samples) : null
      return { branch, move, center, low, high, picked: biggest != null && move === biggest }
    })
    return { ticks, y, slot, columns, unit, picked: biggest != null }
  })
  const describe = (branch: MeasuredBranch, move: Move | null) => {
    if (branch.median == null) return `${branch.branch}: ${branch.error ?? 'not measured yet'}`
    const change = move ? `, ${signed(move.by)} on ${move.from.branch}` : ''
    return `${branch.branch}: median ${withUnit(branch.median, props.run.unit)}${change}`
  }

  return (
    <figure class="measure-chart">
      <div class="measure-plot">
        <svg viewBox={`0 0 ${WIDTH} ${TOP + PLOT + AXIS}`} width={WIDTH} height={TOP + PLOT + AXIS} role="img" aria-label="Median of each branch, bottom of the stack first">
          <For each={shape().ticks}>
            {(tick) => (
              <g class="measure-grid">
                <line x1={LEFT} x2={WIDTH - RIGHT} y1={shape().y(tick)} y2={shape().y(tick)} />
                <text x={LEFT - 8} y={shape().y(tick)} dy="0.32em" text-anchor="end">{compact(tick)}</text>
              </g>
            )}
          </For>
          <For each={shape().columns}>
            {(col, i) => {
              const base = TOP + PLOT
              const top = () => (col.branch.median == null ? base : shape().y(col.branch.median))
              const label = () => (col.high == null ? base : Math.min(top(), shape().y(col.high)))
              return (
                <g
                  class="measure-column"
                  data-picked={col.picked ? '' : undefined}
                  data-faded={shape().picked && !col.picked ? '' : undefined}
                  tabindex="0"
                  aria-label={describe(col.branch, col.move)}
                  onPointerEnter={() => setHovered(i())}
                  onPointerLeave={() => setHovered(null)}
                  onFocus={() => setHovered(i())}
                  onBlur={() => setHovered(null)}
                >
                  <rect class="measure-hit" x={col.center - shape().slot / 2} y={TOP} width={shape().slot} height={PLOT + AXIS} />
                  <Show when={col.branch.median != null}>
                    <path class="measure-bar" d={column(col.center - BAR / 2, top(), base)} />
                  </Show>
                  <Show when={col.low != null && col.high != null && col.high > col.low}>
                    <line class="measure-range" x1={col.center} x2={col.center} y1={shape().y(col.low!)} y2={shape().y(col.high!)} />
                  </Show>
                  <Show when={col.branch.median != null}>
                    <text class="measure-value" x={col.center} y={label() - 6} text-anchor="middle">{compact(col.branch.median!)}</text>
                  </Show>
                  <text class="measure-name" x={col.center} y={base + 15} text-anchor="middle">
                    <title>{col.branch.branch}</title>
                    {fit(nameOf(col.branch), shape().slot - 4)}
                  </text>
                  <Show when={col.picked && col.move}>
                    {(move) => <text class="measure-move" x={col.center} y={base + 30} text-anchor="middle">{signed(move().by)}</text>}
                  </Show>
                  <Show when={col.branch.error}>
                    <text class="measure-missing" x={col.center} y={base - 6} text-anchor="middle">–</text>
                  </Show>
                </g>
              )
            }}
          </For>
          <line class="measure-baseline" x1={LEFT} x2={WIDTH - RIGHT} y1={TOP + PLOT} y2={TOP + PLOT} />
        </svg>
        <Show when={hovered() != null && shape().columns[hovered()!]}>
          {(col) => (
            <div class="measure-tip" role="status" style={col().center < WIDTH * 0.6 ? { left: `${col().center + BAR / 2 + 8}px` } : { right: `${WIDTH - col().center + BAR / 2 + 8}px` }}>
              <strong>{col().branch.median == null ? 'Not measured' : withUnit(col().branch.median!, shape().unit)}</strong>
              <span>{col().branch.branch}{col().branch.pr == null ? '' : ` · #${col().branch.pr}`}</span>
              <Show when={col().move}>{(move) => <span>{signed(move().by)}{move().percent == null ? '' : ` (${signed(move().percent!)}%)`} on {move().from.branch}</span>}</Show>
              <Show when={col().branch.samples.length}>
                <span>{col().branch.samples.length} sample{col().branch.samples.length === 1 ? '' : 's'}{col().low != null && col().high !== col().low ? `, ${rounded(col().low!)} to ${rounded(col().high!)}` : ''}</span>
              </Show>
              <Show when={col().branch.error}>{(error) => <span class="measure-tip-error">{error()}</span>}</Show>
            </div>
          )}
        </Show>
      </div>
      <table class="measure-table">
        <thead>
          <tr><th scope="col">Branch</th><th scope="col">Median{props.run.unit ? ` (${props.run.unit})` : ''}</th><th scope="col">Change</th><th scope="col">Range</th><th scope="col">Samples</th></tr>
        </thead>
        <tbody>
          <For each={shape().columns}>
            {(col) => (
              <tr data-picked={col.picked ? '' : undefined}>
                <th scope="row" title={col.branch.branch}>{col.branch.pr == null ? '' : `#${col.branch.pr} `}{col.branch.branch}</th>
                <Show when={!col.branch.error || col.branch.median != null} fallback={<td colspan={4} class="measure-table-error">{col.branch.error}</td>}>
                  <td>{col.branch.median == null ? '…' : rounded(col.branch.median)}</td>
                  <td>{col.move ? `${signed(col.move.by)}${col.move.percent == null ? '' : ` (${signed(col.move.percent)}%)`}` : ''}</td>
                  <td>{col.low == null ? '' : col.high === col.low ? rounded(col.low) : `${rounded(col.low)}–${rounded(col.high!)}`}</td>
                  <td>{col.branch.samples.length}</td>
                </Show>
              </tr>
            )}
          </For>
        </tbody>
      </table>
    </figure>
  )
}
