import type { EngineInterface, Register } from 'claude-code'

const PANE = 'hud'
const QUOTA_TTL_MS = 60_000
const QUOTA_TICK_MS = 30_000

type Tone = 'ok' | 'warn' | 'bad' | 'muted'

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
      percentage?: number
      usage?: number
      currentValue?: number
    }[]
  }
}

let branch: string | null = null
let dirty = false
let added = 0
let removed = 0
let turns = 0
let tools = 0
let model = ''
let effort = ''

let quotaProvider = ''
let quotaText = ''
let quotaTone: Tone = 'muted'
let quotaSig = ''
let quotaAt = 0
let quotaBusy = false
let timer: { cancel: () => void } | null = null

const k = (n: number) =>
  n >= 1e6 ? `${Math.round(n / 1e5) / 10}M` : n >= 1000 ? `${Math.round(n / 100) / 10}k` : String(n)

const levelColor = (p: number) => (p >= 85 ? 'red' : p >= 60 ? 'yellow' : 'green')

const toneColor = (t: Tone) =>
  t === 'bad' ? 'red' : t === 'warn' ? 'yellow' : t === 'ok' ? 'green' : undefined

const hours = (ms: number) => `${Math.round((ms / 3600000) * 10) / 10}h`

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

async function fetchMiniMax($: EngineInterface, key: string): Promise<{ text: string; tone: Tone }> {
  try {
    const res = await $.http.fetch('https://api.minimax.cn/v1/token_plan/remains', {
      headers: { Authorization: `Bearer ${key}` },
    })
    const body = JSON.parse(res.text) as MiniMaxBody
    const base = body.base_resp
    if (base && base.status_code !== 0) return { text: base.status_msg || '查询失败', tone: 'bad' }
    const all = body.model_remains ?? []
    const m = all.find(x => x.model_name === 'general') ?? all[0]
    if (!m) return { text: '无数据', tone: 'muted' }
    const five = m.current_interval_remaining_percent ?? 0
    const week = m.current_weekly_remaining_percent ?? 0
    const low = Math.min(five, week)
    return {
      text: `5小时 剩${five}% (${hours(m.remains_time ?? 0)}后) · 每周 剩${week}% (${Math.round(
        (m.weekly_remains_time ?? 0) / 86400000,
      )}天后)`,
      tone: low <= 10 ? 'bad' : low <= 30 ? 'warn' : 'ok',
    }
  } catch (e) {
    return { text: `查询失败: ${errText(e)}`, tone: 'bad' }
  }
}

async function fetchDeepSeek($: EngineInterface, key: string): Promise<{ text: string; tone: Tone }> {
  try {
    const res = await $.http.fetch('https://api.deepseek.com/user/balance', {
      headers: { Authorization: `Bearer ${key}` },
    })
    const body = JSON.parse(res.text) as DeepSeekBody
    if (body.error) return { text: body.error.message || '查询失败', tone: 'bad' }
    const list = body.balance_infos ?? []
    const b = list.find(x => x.currency === 'CNY') ?? list[0]
    if (!b) return { text: '无余额数据', tone: 'muted' }
    return {
      text: `余额 ¥${b.total_balance} (充值 ¥${b.topped_up_balance} / 赠金 ¥${b.granted_balance})`,
      tone: body.is_available === false ? 'bad' : 'ok',
    }
  } catch (e) {
    return { text: `查询失败: ${errText(e)}`, tone: 'bad' }
  }
}

async function fetchZhipu($: EngineInterface, key: string): Promise<{ text: string; tone: Tone }> {
  try {
    const res = await $.http.fetch('https://open.bigmodel.cn/api/monitor/usage/quota/limit', {
      headers: { Authorization: key, 'Content-Type': 'application/json' },
    })
    const body = JSON.parse(res.text) as ZhipuBody
    if (!body.success) return { text: body.msg || '查询失败', tone: 'bad' }
    const limits = body.data?.limits ?? []
    const parts: string[] = []
    let low = 100
    for (const l of limits) {
      if (l.type === 'TOKENS_LIMIT') {
        const left = Math.round(100 - (l.percentage ?? 0))
        low = Math.min(low, left)
        parts.push(`剩${left}%`)
      } else if (l.type === 'TIME_LIMIT') parts.push(`${l.currentValue ?? 0}/${l.usage ?? 0}次`)
    }
    const level = body.data?.level ? ` [${body.data.level}]` : ''
    return {
      text: parts.length ? `${parts.join(' · ')}${level}` : '无配额数据',
      tone: low <= 10 ? 'bad' : low <= 30 ? 'warn' : 'ok',
    }
  } catch (e) {
    return { text: `查询失败: ${errText(e)}`, tone: 'bad' }
  }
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
      quotaText = cfg.baseUrl ? `未适配的供应商（${cfg.baseUrl}）` : 'settings.json 未设置 ANTHROPIC_BASE_URL'
      quotaTone = 'muted'
    } else if (!cfg.token) {
      quotaText = 'settings.json 未设置密钥'
      quotaTone = 'muted'
    } else {
      quotaText = '查询中…'
      quotaTone = 'muted'
      $.ui.invalidate('ui.render')
      const answer =
        cfg.provider === 'MiniMax'
          ? await fetchMiniMax($, cfg.token)
          : cfg.provider === 'DeepSeek'
            ? await fetchDeepSeek($, cfg.token)
            : await fetchZhipu($, cfg.token)
      // A profile switch mid-flight beats this answer; drop it.
      if (quotaSig !== sig) return
      quotaText = answer.text
      quotaTone = answer.tone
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
    effort = (await $.env.get('CLAUDE_CODE_EFFORT_LEVEL')) ?? ''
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

  on('turn.complete', async ($, e, next) => {
    turns += 1
    await readGit($)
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
          {model ? <Text dimColor>{shortModel(model)}{effort ? ` · ${effort}` : ''}</Text> : null}
          {branch ? <Text dimColor>{branch}{dirty ? '*' : ''}</Text> : null}
          {added > 0 ? <Text color="green" tabular>+{added}</Text> : null}
          {removed > 0 ? <Text color="red" tabular>-{removed}</Text> : null}
        </Box>
        <Box flexDirection="row" columnGap={2}>
          <Text dimColor>{quotaProvider || '用量'}</Text>
          <Text color={toneColor(quotaTone)}>{quotaText || '…'}</Text>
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
        {row('model', `${model || 'n/a'}${effort ? ` · ${effort}` : ''}`)}
        {row('activity', `${mins}m   turns ${turns}   tools ${tools}`)}
        {row('branch', branch ? `${branch}${dirty ? ' (dirty)' : ''}` : 'not a repo')}
        {added > 0 || removed > 0 ? (
          <Box flexDirection="row" columnGap={2}>
            <Text dimColor>{'diff'.padEnd(8)}</Text>
            <Text color="green" tabular>+{added}</Text>
            <Text color="red" tabular>-{removed}</Text>
          </Box>
        ) : null}
        {limits ? row('limits', limits) : null}
        <Text dimColor>{rule}</Text>
        {row('用量', `${quotaProvider ? `${quotaProvider}  ` : ''}${quotaText || '…'}`, toneColor(quotaTone))}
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
