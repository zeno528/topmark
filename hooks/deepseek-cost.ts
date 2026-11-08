import type { TurnUsage } from 'claude-code'

// Statutory holidays, not makeup days; update when the next year is known.
const holidays: Record<number, string[]> = {
  2026: ['01-01', '02-16', '02-17', '02-18', '02-19', '04-05', '05-01', '05-02', '06-19', '09-25', '10-01', '10-02', '10-03'],
  2027: ['01-01', '02-05', '02-06', '02-07', '02-08', '04-05', '05-01', '05-02', '06-09', '09-15', '10-01', '10-02', '10-03'],
}

function peakAt(ms: number): boolean | null {
  const d = new Date(ms + 8 * 3600_000)
  const year = d.getUTCFullYear()
  if (!holidays[year]) return null
  const day = d.toISOString().slice(5, 10)
  const weekday = d.getUTCDay()
  const hour = d.getUTCHours()
  return weekday !== 0 && weekday !== 6 && !holidays[year].includes(day) &&
    ((hour >= 9 && hour < 12) || (hour >= 14 && hour < 18))
}

export function deepseekCost(usage: TurnUsage, started: number, ended: number): number | null {
  if (started < Date.parse('2026-09-10T04:00:00Z')) return null
  const model = usage.model.toLowerCase().replace(/\[.*\]$/, '')
  const pro = model === 'deepseek-v4-pro' || model.startsWith('claude-opus')
  if (!pro && !['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp'].includes(model) && !model.startsWith('claude-')) return null
  const peak = peakAt(started)
  if (peak === null || peak !== peakAt(ended)) return null
  const { input_tokens: input, output_tokens: output, cache_read_input_tokens: cached, cache_creation_input_tokens: created } = usage
  if (![input, output, cached, created].every(n => Number.isSafeInteger(n) && n >= 0) || created !== 0) return null
  const [hit, miss, out] = pro ? [0.30, 9, 27] : [0.04, 2, 8]
  return (cached * hit + input * miss + output * out) * (peak ? 1 : 0.5) / 1_000_000
}
