import type { ClientModule } from 'claude-code'

export const DIFF_DURATION = 300

export const tween = (from: number, to: number, progress: number) =>
  Math.round(from + (to - from) * (1 - (1 - Math.min(1, Math.max(0, progress))) ** 3))

type Props = { value: number; prefix: string; color: string }
type State = { value: number; target: number; stop?: () => void }

const Counter: ClientModule<Props, State> = (props, surface) => {
  const { Text } = surface.elements
  let state = surface.state
  if (!state) {
    state = { value: props.value, target: props.value }
    surface.setState(state)
  } else if (state.target !== props.value) {
    state.stop?.()
    const from = state.value
    let elapsed = 0
    state = { ...state, target: props.value }
    const current = state
    current.stop = surface.every(30, () => {
      elapsed += 30
      current.value = tween(from, current.target, elapsed / DIFF_DURATION)
      if (elapsed >= DIFF_DURATION) {
        current.stop?.()
        current.stop = undefined
      }
      surface.setState({ ...current })
    })
    surface.setState(state)
  }
  return <Text color={props.color} tabular>{props.prefix}{state.value}</Text>
}

export default Counter

export function rollingSvg(from: number, to: number, prefix: '+' | '-') {
  const digits = Math.max(String(from).length, String(to).length)
  const old = String(from).padStart(digits, ' ')
  const next = String(to).padStart(digits, ' ')
  const offset = to >= from ? 20 : -20
  const text = (char: string, x: number) => `<text x="${x}" y="15">${char}</text>`
  const move = (start: number, end: number) =>
    `<animateTransform attributeName="transform" type="translate" from="0 ${start}" to="0 ${end}" dur="${DIFF_DURATION}ms" fill="freeze"/>`
  const body = Array.from(next, (char, i) => {
    const x = (i + 1) * 8.4
    return char === old[i] ? text(char, x) :
      `<g class="out">${text(old[i]!, x)}${move(0, -offset)}</g>` +
      `<g class="in">${text(char, x)}${move(offset, 0)}</g>`
  }).join('')
  const width = Math.ceil((digits + 1) * 8.4)
  return {
    width,
    source: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="20" viewBox="0 0 ${width} 20" overflow="hidden">` +
      '<style>@media(prefers-reduced-motion:reduce){.out{display:none}.in{transform:none!important}}</style>' +
      `<g fill="${prefix === '+' ? '#22c55e' : '#ef4444'}" font-family="ui-monospace,Menlo,monospace" font-size="14" xml:space="preserve">` +
      text(prefix, 0) + body + '</g></svg>',
  }
}
