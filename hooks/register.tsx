import type { EngineInterface, Register } from 'claude-code'

const PANE = 'hud'
const QUOTA_TTL_MS = 60_000
const QUOTA_TICK_MS = 30_000

type Tone = 'ok' | 'warn' | 'bad' | 'muted'

// One run of quota text. Only the figures carry a tone; the words around them
// stay plain or dim, so the colour marks the number and nothing else.
type QuotaPart = { text: string; tone?: Tone; dim?: boolean }

type MiniMaxBody = {
  base_resp?: { status_code?: number; status_msg?: string }
  model_remains?: {
    model_name?: string
    remains_time?: number
    weekly_remains_time?: number
    current_interval_remaining_percent?: number
    current_weekly_remaining_percent?: number
  }[]
}

type DeepSeekBody = {
  is_available?: boolean
  balance_infos?: {
    currency?: string
    total_balance?: string
    granted_balance?: string
    topped_up_balance?: string
  }[]
  error?: { message?: string }
}

type ZhipuBody = {
  success?: boolean
  msg?: string
  data?: {
    level?: string
    limits?: {
      type?: string
      unit?: number
      number?: number
      percentage?: number
      nextResetTime?: number
    }[]
  }
}

let branch: string | null = null
let dirty = false
let added = 0
let removed = 0
// The tree as the round began (its `turn.start`); the round's own diff is
// today's totals against this baseline, cleared when the next round begins.
let baseAdded = 0
let baseRemoved = 0
let turnAdded = 0
let turnRemoved = 0
let turns = 0
let tools = 0
let model = ''
let effort = ''

let quotaProvider = ''
let quotaText = ''
let quotaParts: QuotaPart[] = []
let quotaSig = ''
let quotaAt = 0
let quotaBusy = false
let timer: { cancel: () => void } | null = null

const k = (n: number) =>
  n >= 1e6 ? `${Math.round(n / 1e5) / 10}M` : n >= 1000 ? `${Math.round(n / 100) / 10}k` : String(n)

const levelColor = (p: number) => (p >= 85 ? 'red' : p >= 60 ? 'yellow' : 'green')

// The effort levels in Claude Code's own colours, low to max: yellow, green,
// blue, light purple, deep purple.
const effortColor = (level: string) => {
  switch (level.toLowerCase()) {
    case 'low':
      return 'yellow'
    case 'medium':
      return 'green'
    case 'high':
      return 'blue'
    case 'xhigh':
      return 'magentaBright'
    case 'max':
      return 'magenta'
    default:
      return undefined
  }
}

const toneColor = (t: Tone) =>
  t === 'bad' ? 'red' : t === 'warn' ? 'yellow' : t === 'ok' ? 'green' : undefined

// Countdowns read "1h4m" and "4d12h": minutes for the 5-hour window, hours
// for the weekly one, and the leading unit alone when the rest is zero.
const countdownMinutes = (ms: number) => {
  const total = Math.max(0, Math.round(ms / 60000))
  const h = Math.floor(total / 60)
  const m = total % 60
  return h === 0 ? `${m}m` : m === 0 ? `${h}h` : `${h}h${m}m`
}

const countdownHours = (ms: number) => {
  const total = Math.max(0, Math.round(ms / 3600000))
  const d = Math.floor(total / 24)
  const h = total % 24
  return d === 0 ? `${h}h` : h === 0 ? `${d}d` : `${d}d${h}h`
}

// "MiniMax-M3.1-Flash[1M]" reads better in a band as "MiniMax-M3.1-Flash"
const shortModel = (m: string) => m.replace(/\[[^\]]*\]$/, '')

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e))

// The provider comes from the active config, never from a hard-coded list:
// whichever base URL settings.json points at is the one queried.
const detectProvider = (baseUrl: string): string => {
  const u = baseUrl.toLowerCase()
  if (u.includes('minimax')) return 'MiniMax'
  if (u.includes('deepseek')) return 'DeepSeek'
  if (u.includes('bigmodel') || u.includes('zhipu')) return '智谱'
  return ''
}

// Effort lives per model in the merged settings (`modelSettings.<model>`);
// the CLAUDE_CODE_EFFORT_LEVEL env var is only the session-wide default, so a
// mid-session switch never lands there. Look the id up whole and suffix-stripped.
async function readEffort($: EngineInterface, modelId: string): Promise<string> {
  const ms = (await $.settings.read({ key: 'modelSettings' })) as
    | Record<string, { effortLevel?: string }>
    | undefined
  const byModel = ms?.[modelId] ?? ms?.[shortModel(modelId)]
  return byModel?.effortLevel ?? (await $.env.get('CLAUDE_CODE_EFFORT_LEVEL')) ?? ''
}

type Config = { provider: string; baseUrl: string; token: string }

// settings.json is the single source of truth: the profile switcher rewrites
// its `env` block, so reading the merged settings follows the switch.
async function readConfig($: EngineInterface): Promise<Config> {
  const settings = await $.settings.read()
  const env = (settings.env ?? {}) as Record<string, unknown>
  const baseUrl = typeof env.ANTHROPIC_BASE_URL === 'string' ? env.ANTHROPIC_BASE_URL : ''
  const token =
    typeof env.ANTHROPIC_AUTH_TOKEN === 'string'
      ? env.ANTHROPIC_AUTH_TOKEN
      : typeof env.ANTHROPIC_API_KEY === 'string'
        ? env.ANTHROPIC_API_KEY
        : ''
  return { provider: detectProvider(baseUrl), baseUrl, token }
}

// A folder that is not a repository answers with an error; that is not this
// mod's problem, so the band simply leaves the branch out.
async function readGit($: EngineInterface) {
  try {
    const [status, diff] = await Promise.all([
      $.process.run(['git', 'status', '--porcelain', '--branch']),
      $.process.run(['git', 'diff', '--numstat']),
    ])
    const lines = status.exitCode === 0 ? status.stdout.split('\n') : []
    const head = lines[0] ?? ''
    branch = head.startsWith('## ') ? head.slice(3).split('...')[0] : null
    dirty = lines.slice(1).some(l => l.trim().length > 0)
    // The working tree's tracked changes, the way `git diff --numstat` counts
    // them: "added<TAB>deleted<TAB>path", with "-" for binary files.
    added = 0
    removed = 0
    if (diff.exitCode === 0) {
      for (const line of diff.stdout.split('\n')) {
        const [a, d] = line.split('\t')
        added += Number(a) || 0
        removed += Number(d) || 0
      }
    }
  } catch {
    branch = null
    dirty = false
    added = 0
    removed = 0
  }
}

const toneOf = (left: number): Tone => (left <= 10 ? 'bad' : left <= 30 ? 'warn' : 'ok')

async function fetchMiniMax($: EngineInterface, key: string): Promise<{ parts: QuotaPart[] }> {
  try {
    const res = await $.http.fetch('https://api.minimax.cn/v1/token_plan/remains', {
      headers: { Authorization: `Bearer ${key}` },
    })
    const body = JSON.parse(res.text) as MiniMaxBody
    const base = body.base_resp
    if (base && base.status_code !== 0) return { parts: [{ text: base.status_msg || '查询失败', tone: 'bad' }] }
    const all = body.model_remains ?? []
    const m = all.find(x => x.model_name === 'general') ?? all[0]
    if (!m) return { parts: [{ text: '无数据', dim: true }] }
    const five = m.current_interval_remaining_percent ?? 0
    const week = m.current_weekly_remaining_percent ?? 0
    return {
      parts: [
        { text: '5小时 剩' },
        { text: `${five}%`, tone: toneOf(five) },
        { text: ` (${countdownMinutes(m.remains_time ?? 0)}) · 每周 剩` },
        { text: `${week}%`, tone: toneOf(week) },
        { text: ` (${countdownHours(m.weekly_remains_time ?? 0)})` },
      ],
    }
  } catch (e) {
    return { parts: [{ text: `查询失败: ${errText(e)}`, tone: 'bad' }] }
  }
}

async function fetchDeepSeek($: EngineInterface, key: string): Promise<{ parts: QuotaPart[] }> {
  try {
    const res = await $.http.fetch('https://api.deepseek.com/user/balance', {
      headers: { Authorization: `Bearer ${key}` },
    })
    const body = JSON.parse(res.text) as DeepSeekBody
    if (body.error) return { parts: [{ text: body.error.message || '查询失败', tone: 'bad' }] }
    const list = body.balance_infos ?? []
    const b = list.find(x => x.currency === 'CNY') ?? list[0]
    if (!b) return { parts: [{ text: '无余额数据', dim: true }] }
    return {
      parts: [
        { text: '余额 ' },
        { text: `¥${b.total_balance}`, tone: body.is_available === false ? 'bad' : 'ok' },
        { text: ` (充值 ¥${b.topped_up_balance} / 赠金 ¥${b.granted_balance})`, dim: true },
      ],
    }
  } catch (e) {
    return { parts: [{ text: `查询失败: ${errText(e)}`, tone: 'bad' }] }
  }
}

// Zhipu names its windows "unit × number": 3 = hour, 5 = month, 6 = week.
// Labels read the way the MiniMax row does: "5小时", "每周", "每月".
const zhipuWindowLabel = (l: { unit?: number; number?: number }): string => {
  const n = l.number ?? 1
  switch (l.unit) {
    case 3:
      return `${n}小时`
    case 5:
      return n === 1 ? '每月' : `${n}月`
    case 6:
      return n === 1 ? '每周' : `${n}周`
    default:
      return '窗口'
  }
}

async function fetchZhipu($: EngineInterface, key: string): Promise<{ parts: QuotaPart[] }> {
  try {
    const res = await $.http.fetch('https://open.bigmodel.cn/api/monitor/usage/quota/limit', {
      headers: { Authorization: key, 'Content-Type': 'application/json' },
    })
    const body = JSON.parse(res.text) as ZhipuBody
    if (!body.success) return { parts: [{ text: body.msg || '查询失败', tone: 'bad' }] }
    // Token windows only, shortest first, so the row reads like MiniMax's:
    // the 5-hour window, then the weekly one.
    const limits = (body.data?.limits ?? [])
      .filter(l => l.type === 'TOKENS_LIMIT')
      .sort((a, b) => (a.nextResetTime ?? Infinity) - (b.nextResetTime ?? Infinity))
    const parts: QuotaPart[] = []
    const now = Date.now()
    for (const l of limits) {
      const left = Math.round(100 - (l.percentage ?? 0))
      if (parts.length) parts.push({ text: ' · ' })
      parts.push({ text: `${zhipuWindowLabel(l)} 剩` })
      parts.push({ text: `${left}%`, tone: toneOf(left) })
      if (l.nextResetTime !== undefined) {
        const ms = l.nextResetTime - now
        // Same precision as MiniMax: minutes inside a day, hours beyond it.
        parts.push({ text: ` (${ms <= 86400000 ? countdownMinutes(ms) : countdownHours(ms)})` })
      }
    }
    // Levels come as `lite`, `pro`, `max`: the badge reads better capitalised.
    if (body.data?.level) {
      const level = body.data.level
      parts.push({ text: ` [${level[0].toUpperCase()}${level.slice(1)}]`, dim: true })
    }
    return { parts: parts.length ? parts : [{ text: '无配额数据', dim: true }] }
  } catch (e) {
    return { parts: [{ text: `查询失败: ${errText(e)}`, tone: 'bad' }] }
  }
}

function setQuota(parts: QuotaPart[]) {
  quotaParts = parts
  quotaText = parts.map(p => p.text).join('')
}

async function refreshQuota($: EngineInterface, force: boolean) {
  if (quotaBusy) return
  const cfg = await readConfig($)
  const sig = `${cfg.baseUrl}\u0000${cfg.token}`
  // Same provider and a fresh answer: nothing to pay for.
  if (!force && sig === quotaSig && Date.now() - quotaAt < QUOTA_TTL_MS) return

  quotaBusy = true
  quotaSig = sig
  quotaProvider = cfg.provider
  try {
    if (!cfg.provider) {
      setQuota([
        {
          text: cfg.baseUrl ? `未适配的供应商（${cfg.baseUrl}）` : 'settings.json 未设置 ANTHROPIC_BASE_URL',
          dim: true,
        },
      ])
    } else if (!cfg.token) {
      setQuota([{ text: 'settings.json 未设置密钥', dim: true }])
    } else {
      setQuota([{ text: '查询中…', dim: true }])
      $.ui.invalidate('ui.render')
      const answer =
        cfg.provider === 'MiniMax'
          ? await fetchMiniMax($, cfg.token)
          : cfg.provider === 'DeepSeek'
            ? await fetchDeepSeek($, cfg.token)
            : await fetchZhipu($, cfg.token)
      // A profile switch mid-flight beats this answer; drop it.
      if (quotaSig !== sig) return
      setQuota(answer.parts)
    }
  } finally {
    quotaAt = Date.now()
    quotaBusy = false
    $.ui.invalidate('ui.render')
  }
}

const quietly = (p: Promise<unknown>) => {
  p.catch(() => {})
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await readGit($)
    model = await $.session.model()
    effort = await readEffort($, model)
    // A taken command name throws; it must not take the rest of the hook down.
    try {
      await $.command.register({ name: 'hud', description: 'Open the session HUD pane' })
    } catch {}
    try {
      await $.command.register({ name: 'quota', description: 'Query the active provider usage' })
    } catch {}
    timer?.cancel()
    timer = $.clock.every(QUOTA_TICK_MS, () => quietly(refreshQuota($, false)))
    quietly(refreshQuota($, false))
    return next(e)
  })

  on('session.end', ($, e, next) => {
    timer?.cancel()
    timer = null
    return next(e)
  })

  // The stream event: the request's own model and effort, after any silent
  // downgrade for the model. The one form that loads on a streaming event.
  on('turn.step', async function* ($, e, next) {
    model = e.model
    effort = e.effort ?? effort
    yield* next(e)
  })

  on('tool.call', ($, e, next) => {
    tools += 1
    return next(e)
  })

  // A round of the main loop begins: its diff starts over, baselined against
  // the tree as it stands now. A subagent's turn belongs to the round around
  // it, so those starts pass through untouched.
  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      turnAdded = 0
      turnRemoved = 0
      await readGit($)
      baseAdded = added
      baseRemoved = removed
      $.ui.invalidate('ui.render')
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    turns += 1
    await readGit($)
    // The round's own share; clamped at 0, a round that undoes earlier work
    // owes no negative rows.
    if (e.agentId === undefined) {
      turnAdded = Math.max(0, added - baseAdded)
      turnRemoved = Math.max(0, removed - baseRemoved)
    }
    // Reads the config every turn, so a profile switch shows up at once.
    quietly(refreshQuota($, false))
    $.ui.invalidate('ui.render')
    return next(e)
  })

  on('command.run', { command: 'hud' }, async $ => {
    await $.ui.open({ id: PANE, title: 'Session' })
    return {}
  })

  on('command.run', { command: 'quota' }, async $ => {
    await refreshQuota($, true)
    await $.ui.open({ id: PANE, title: 'Session' })
    return { text: `${quotaProvider ? `${quotaProvider}: ` : ''}${quotaText}` }
  })

  // After any command settles, re-read what it may have switched — `/model`
  // above all — so the band's fields follow at once instead of at the next
  // turn's first chunk. Model and effort go together: effort is keyed by
  // model in the settings, one read for both.
  on('command.run', async ($, e, next) => {
    const r = await next(e)
    model = await $.session.model()
    effort = await readEffort($, model)
    $.ui.invalidate('ui.render')
    return r
  })

  // Two rows: the session on top, the provider's own usage under it. Nothing
  // awaits here except the engine's own usage read.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const { Box, Text } = $.ui.resolve(e)
    const { context, cost } = await $.session.usage()
    const pct = Math.round(context.percent ?? 0)
    const color = levelColor(pct)
    return (
      <Box flexDirection="column" borderStyle="quote" borderColor={color}>
        <Box flexDirection="row" columnGap={2}>
          <Text dimColor>ctx</Text>
          <Text color={color} tabular>{pct}%</Text>
          <Text dimColor tabular>{k(context.tokens ?? 0)}/{k(context.window)}</Text>
          {cost ? <Text dimColor tabular>${cost.usd.toFixed(2)}</Text> : null}
          {model ? (
            <Box flexDirection="row" columnGap={1}>
              <Text color="cyan">{shortModel(model)}</Text>
              {effort ? <Text dimColor>·</Text> : null}
              {effort ? <Text color={effortColor(effort)}>{effort}</Text> : null}
            </Box>
          ) : null}
          {branch ? <Text dimColor>{branch}{dirty ? '*' : ''}</Text> : null}
          {added > 0 ? <Text color="green" tabular>+{added}</Text> : null}
          {removed > 0 ? <Text color="red" tabular>-{removed}</Text> : null}
          {turnAdded > 0 || turnRemoved > 0 ? (
            <Box flexDirection="row" columnGap={2}>
              <Text dimColor>↻</Text>
              {turnAdded > 0 ? <Text color="green" tabular>+{turnAdded}</Text> : null}
              {turnRemoved > 0 ? <Text color="red" tabular>-{turnRemoved}</Text> : null}
            </Box>
          ) : null}
        </Box>
        <Box flexDirection="row" columnGap={2}>
          <Text dimColor>usage</Text>
          <Box flexDirection="row">
            {quotaProvider ? <Text>{`${quotaProvider}  `}</Text> : null}
            {quotaParts.length > 0 ? (
              quotaParts.map(p => (
                <Text color={p.tone ? toneColor(p.tone) : undefined} dimColor={p.dim}>
                  {p.text}
                </Text>
              ))
            ) : (
              <Text dimColor>…</Text>
            )}
          </Box>
        </Box>
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const { context, cost, rateLimits, startedAt } = await $.session.usage()
    const pct = Math.round(context.percent ?? 0)
    const color = levelColor(pct)
    const mins = Math.max(0, Math.round(((await $.clock.now()) - startedAt) / 60000))
    const limits = rateLimits.map(r => `${r.kind} 剩${Math.round(100 - r.percentUsed)}%`).join('   ')
    const rule = '─'.repeat(Math.max(12, Math.min(e.props.bodyColumns - 2, 60)))
    const row = (label: string, value: string, rowColor?: string) => (
      <Box flexDirection="row" columnGap={2}>
        <Text dimColor>{label.padEnd(8)}</Text>
        <Text color={rowColor}>{value}</Text>
      </Box>
    )
    return (
      <Box flexDirection="column">
        {row('context', `${pct}%   ${k(context.tokens ?? 0)} / ${k(context.window)}`, color)}
        {row('cost', cost ? `$${cost.usd.toFixed(4)}` : 'n/a')}
        <Box flexDirection="row" columnGap={2}>
          <Text dimColor>{'model'.padEnd(8)}</Text>
          <Text color="cyan">{model || 'n/a'}</Text>
          {effort ? <Text dimColor>·</Text> : null}
          {effort ? <Text color={effortColor(effort)}>{effort}</Text> : null}
        </Box>
        {row('activity', `${mins}m   turns ${turns}   tools ${tools}`)}
        {row('branch', branch ? `${branch}${dirty ? ' (dirty)' : ''}` : 'not a repo')}
        {added > 0 || removed > 0 ? (
          <Box flexDirection="row" columnGap={2}>
            <Text dimColor>{'diff'.padEnd(8)}</Text>
            <Text color="green" tabular>+{added}</Text>
            <Text color="red" tabular>-{removed}</Text>
          </Box>
        ) : null}
        {turnAdded > 0 || turnRemoved > 0 ? (
          <Box flexDirection="row" columnGap={2}>
            <Text dimColor>{'turn'.padEnd(8)}</Text>
            <Text color="green" tabular>+{turnAdded}</Text>
            <Text color="red" tabular>-{turnRemoved}</Text>
          </Box>
        ) : null}
        {limits ? row('limits', limits) : null}
        <Text dimColor>{rule}</Text>
        <Box flexDirection="row" columnGap={2}>
          <Text dimColor>{'用量'.padEnd(8)}</Text>
          <Box flexDirection="row">
            {quotaProvider ? <Text>{`${quotaProvider}  `}</Text> : null}
            {quotaParts.map(p => (
              <Text color={p.tone ? toneColor(p.tone) : undefined} dimColor={p.dim}>
                {p.text}
              </Text>
            ))}
          </Box>
        </Box>
        <Box flexDirection="row" columnGap={2}>
          <Button
            key="refresh"
            label="刷新用量"
            onPress={async () => {
              await refreshQuota($, true)
            }}
          />
        </Box>
      </Box>
    )
  })
}
