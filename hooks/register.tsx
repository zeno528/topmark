import type { EngineInterface, Register, RenderInput } from 'claude-code'
import { DIFF_DURATION, rollingSvg, tween } from './diff-counter'
import { deepseekCost } from './deepseek-cost'

const PANE = 'hud'
const QUOTA_TTL_MS = 60_000
const QUOTA_TICK_MS = 30_000
const GIT_TICK_MS = 2_000
const SERVER_TICK_MS = 3_000

type Tone = 'ok' | 'warn' | 'bad'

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
let cwd = ''
let dirty = false
let added = 0
let removed = 0
let turns = 0
let tools = 0
let model = ''
let effort = ''
let sessionMax = false
let effortOutput = ''
let effortMessagesKey = ''
// A command dialog (`/model`, `/effort`) is open, or was since the last change.
let dialogOpen = false
// Token speed: the last finished step's tok/s. None is shown while a step streams.
let speed: number | null = null
// The wait before the first token of the last finished main-loop step, in ms.
let ttft: number | null = null

let quotaProvider = ''
let quotaText = ''
let quotaParts: QuotaPart[] = []
let quotaSig = ''
// The configuration the model and its level were last read for.
let modelSig = ''
let quotaAt = 0
let quotaRefresh: Promise<void> | null = null
let timer: { cancel: () => void } | null = null
let gitTimer: { cancel: () => void } | null = null
let gitRefresh: Promise<void> | null = null
// Local servers: the processes listening inside the project right now. A server
// that ended is gone from the list at the next read; nothing is remembered.
type Server = { pid: number; port: number; command: string }
let projectRoot = ''
let servers: Server[] = []
let serversKey = ''
let serverTimer: { cancel: () => void } | null = null
let serverRefresh: Promise<void> | null = null
const diffMotion = new Map<string, { from: number; value: number; at: number }>()
const failedCounters = new Set<string>()
type Cost = { amount: number; partial: boolean }
const costs = new Map<string, Promise<Cost>>()
let costWrites = Promise.resolve()

async function sessionCost($: EngineInterface) {
  const id = await $.session.id()
  let pending = costs.get(id)
  if (!pending) {
    pending = (async () => {
      const saved = await $.store.get(`deepseek-cost:${id}`)
      if (saved && typeof saved === 'object' && typeof (saved as Cost).amount === 'number' && typeof (saved as Cost).partial === 'boolean') return saved as Cost
      const messages = await $.session.messages()
      return { amount: 0, partial: messages.some(message => message.role === 'assistant') }
    })()
    costs.set(id, pending)
  }
  return { id, cost: await pending }
}

function saveCost($: EngineInterface, id: string, cost: Cost) {
  const snapshot = { ...cost }
  costWrites = costWrites.then(() => $.store.set(`deepseek-cost:${id}`, snapshot)).catch(() => { cost.partial = true })
}

const costText = (cost: Cost) => `预估 ¥${cost.amount.toFixed(2)}`

// A step that reports no usage falls back to its chunks: a CJK character ≈1
// token, anything else ≈4 characters a token.
const CJK = /[\u3400-\u9fff\uf900-\ufaff]/g
const estimateTokens = (text: string) => {
  const cjk = text.match(CJK)?.length ?? 0
  return cjk + (text.length - cjk) / 4
}

// The last settled rate; the host and DeepSeek Harness show none mid-stream.
// Whole numbers from 10 up, one decimal below, the way the host shows it.
// The engine reports no figures between a window's responses; keep the last ones
// rather than flashing zero. A live window always carries a system prompt, so a
// zero reading is a gap, not a measurement.
let lastContext: { tokens: number; percent: number } | null = null
const contextFigures = (context: { tokens?: number; percent?: number }) => {
  if (context.tokens) lastContext = { tokens: context.tokens, percent: context.percent ?? 0 }
  return lastContext ?? { tokens: context.tokens ?? 0, percent: context.percent ?? 0 }
}

const speedText = () => (speed === null ? '' : `${speed >= 10 ? Math.round(speed) : Math.round(speed * 10) / 10}`)

function diffCounter($: EngineInterface, e: RenderInput, slot: string, value: number, now: number) {
  const prefix = slot.endsWith('Added') ? '+' : '-'
  const color = prefix === '+' ? 'green' : 'red'
  const key = `diff-${slot}`
  const address = `${e.surface}:${e.component}:${key}`
  if (e.surface === 'terminal' && !failedCounters.has(address)) {
    const { Client } = $.ui.resolve(e)
    // The counter persists across turns; Git refreshes can raise or lower it.
    return <Client key={key} module="./diff-counter.tsx" props={{ value, prefix, color }} />
  }
  if (e.surface === 'desktop') {
    const { Svg } = $.ui.resolve(e)
    let motion = diffMotion.get(address)
    if (!motion) {
      motion = { from: value, value, at: now }
    } else if (motion.value !== value) {
      motion = { from: tween(motion.from, motion.value, (now - motion.at) / DIFF_DURATION), value, at: now }
    }
    diffMotion.set(address, motion)
    const from = now - motion.at < DIFF_DURATION ? motion.from : value
    const svg = rollingSvg(from, value, prefix)
    // The isolated interactive frame enables SVG animation without scripts.
    return <Svg source={svg.source} width={svg.width} height={20} alt={`${prefix}${value}`} isInteractive />
  }
  const { Text } = $.ui.resolve(e)
  return <Text color={color} tabular>{prefix}{value}</Text>
}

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

// The level the engine will send, in its own order (checked against 2.1.310):
// the env var first — it outranks the settings, /effort says so — then the
// per-model setting, then the top-level one. With none set the engine sends
// the model's own default and its chip reads High (seen with no effort key in
// any settings source), so the band shows `high` until a turn reports one.
async function readEffort($: EngineInterface, modelId: string): Promise<string> {
  const env = (await $.env.get('CLAUDE_CODE_EFFORT_LEVEL'))?.toLowerCase() ?? ''
  // `unset` and `auto` turn the parameter off; they are not levels.
  if (/^(low|medium|high|xhigh|max)$/.test(env)) return env
  if (sessionMax) return 'max'
  const ms = (await $.settings.read({ key: 'modelSettings' })) as
    | Record<string, { effortLevel?: string }>
    | undefined
  // settings.json keys the model lower-cased (`minimax-m3.1-flash`) while the
  // session reports the id as the model spells it, with or without `[1M]`.
  const wanted = [modelId, shortModel(modelId)].map(k => k.toLowerCase())
  const byModel = Object.entries(ms ?? {}).find(([k]) => wanted.includes(k.toLowerCase()))?.[1]
  return (
    byModel?.effortLevel ??
    ((await $.settings.read({ key: 'effortLevel' })) as string | undefined) ??
    'high'
  )
}

// A panel's confirmation is committed after command.run returns.
async function refreshCommandEffort($: EngineInterface) {
  const messages = await $.session.messages()
  const key = JSON.stringify([messages.length, messages.at(-1)?.text, messages.at(-2)?.text])
  if (key === effortMessagesKey) return
  effortMessagesKey = key
  for (let i = messages.length - 2; i >= 0; i--) {
    if (messages[i].role !== 'user' || !/^<command-name>\/(effort|model)<\/command-name>/.test(messages[i].text)) continue
    const output = messages[i + 1]
    if (output.role !== 'user' || !output.text.startsWith('<local-command-stdout>')) continue
    // shortcut: parse 2.1.310's confirmation text until a session effort getter exists.
    const text = output.text.slice('<local-command-stdout>'.length)
    const confirmed = text.match(/(?:^Set effort level to |^Current effort level: | with |; set to ')(low|medium|high|xhigh|max)(?= \(| effort\b|' instead)/)?.[1]
    if (!confirmed && !text.startsWith('Effort level set to auto')) continue
    const key = `${i}:${text}`
    if (effortOutput !== key) {
      effortOutput = key
      sessionMax = confirmed === 'max'
      effort = confirmed ?? await readEffort($, model)
    }
    return
  }
}

// Re-read what a command may have switched, and redraw only when it did.
async function syncModelEffort($: EngineInterface) {
  const before = `${model}\u0000${effort}`
  model = await $.session.model()
  effort = await readEffort($, model)
  await refreshCommandEffort($)
  if (`${model}\u0000${effort}` !== before) $.ui.invalidate('ui.render')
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
  let inRepo = false
  try {
    const root = await $.process.run(['git', 'rev-parse', '--show-toplevel'])
    if (root.exitCode !== 0) throw new Error('not a repository')
    inRepo = true
    const gitRoot = root.stdout.trim()
    projectRoot = gitRoot
    const [status, diff, untracked] = await Promise.all([
      $.process.run(['git', 'status', '--porcelain', '--branch'], { cwd: gitRoot }),
      $.process.run(['git', 'diff', '--numstat', 'HEAD', '--'], { cwd: gitRoot }),
      $.process.run(['git', 'ls-files', '--others', '--exclude-standard', '-z'], { cwd: gitRoot }),
    ])
    if (status.exitCode !== 0 || status.isStdoutTruncated || diff.isStdoutTruncated || untracked.exitCode !== 0 || untracked.isStdoutTruncated) throw new Error('incomplete git output')
    const lines = status.exitCode === 0 ? status.stdout.split('\n') : []
    const head = lines[0] ?? ''
    if (diff.exitCode !== 0 && !/^## (No commits yet on|Initial commit on) /.test(head)) throw new Error('git diff failed')
    branch = head.startsWith('## ') ? head.slice(3).split('...')[0] : null
    dirty = lines.slice(1).some(l => l.trim().length > 0)
    const stats = diff.exitCode === 0 ? [diff.stdout] : []
    // Before the first commit every existing file is new, including staged files.
    const files = diff.exitCode === 0 ? untracked : await $.process.run(
      ['git', 'ls-files', '--cached', '--others', '--exclude-standard', '-z'], { cwd: gitRoot },
    )
    if (files.exitCode !== 0 || files.isStdoutTruncated) throw new Error('incomplete file list')
    const paths = [...new Set(files.stdout.split('\0').filter(Boolean))]
    const deleted = paths.length && diff.exitCode === 0
      ? await $.process.run(['git', 'diff', '--cached', '--name-only', '--diff-filter=D', '-z'], { cwd: gitRoot })
      : null
    if (deleted && (deleted.exitCode !== 0 || deleted.isStdoutTruncated)) throw new Error('incomplete deleted file list')
    const restored = new Set(deleted?.stdout.split('\0').filter(Boolean))
    let adjustment = 0
    // Bound subprocess concurrency when a generator creates many new files.
    for (let i = 0; i < paths.length; i += 4) {
      const batch = await Promise.all(paths.slice(i, i + 4).map(async path => {
        if (!restored.has(path)) return $.process.run(['git', 'diff', '--no-index', '--numstat', '--', '/dev/null', path], { cwd: gitRoot })
        const old = await $.process.run(['git', 'diff', '--numstat', 'HEAD', '--', `:(literal)${path}`], { cwd: gitRoot })
        if (old.exitCode !== 0 || old.isStdoutTruncated) throw new Error('incomplete deleted file diff')
        adjustment += Number(old.stdout.split('\t')[1]) || 0
        return $.process.run(['sh', '-c', 'f=$(mktemp "${TMPDIR:-/tmp}/topmark.XXXXXX") || exit; trap \'rm -f "$f"\' EXIT; git show "HEAD:$1" > "$f" || exit; git diff --no-index --numstat -- "$f" "$1"', 'topmark', path], { cwd: gitRoot })
      }))
      for (const result of batch) {
        if ((result.exitCode !== 0 && result.exitCode !== 1) || result.isStdoutTruncated || result.stderr) throw new Error('incomplete file diff')
        stats.push(result.stdout)
      }
    }
    let nextAdded = 0
    let nextRemoved = 0
    for (const stat of stats) {
      for (const line of stat.split('\n')) {
        const [a, d] = line.split('\t')
        nextAdded += Number(a) || 0
        nextRemoved += Number(d) || 0
      }
    }
    added = nextAdded
    removed = nextRemoved - adjustment
  } catch {
    // Not a repository is an answer; any later failure keeps the last figures for the next tick.
    if (!inRepo) {
      projectRoot = ''
      branch = null
      dirty = false
      added = 0
      removed = 0
    }
  }
}

function refreshGit($: EngineInterface): Promise<void> {
  // Parallel tools and the timer share one Git read.
  if (gitRefresh) return gitRefresh
  gitRefresh = (async () => {
    const before = [branch, dirty, added, removed]
    await readGit($)
    const after = [branch, dirty, added, removed]
    if (before.some((value, i) => value !== after[i])) $.ui.invalidate('ui.render')
  })().finally(() => { gitRefresh = null })
  return gitRefresh
}

// The project's listening TCP processes: the dev servers an agent or the person
// started, whichever session started them.
// shortcut: `lsof` only; a machine without it shows no servers.
async function readServers($: EngineInterface): Promise<Server[]> {
  const listen = await $.process.run(['lsof', '-nP', '-iTCP', '-sTCP:LISTEN', '-Fpn'])
  if (listen.isStdoutTruncated || (listen.exitCode !== 0 && (listen.stdout || listen.stderr))) throw new Error('lsof failed')
  const ports = new Map<number, number>()
  let pid = 0
  for (const line of listen.stdout.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1))
    else if (line.startsWith('n') && !ports.has(pid)) ports.set(pid, Number(line.slice(line.lastIndexOf(':') + 1)))
  }
  if (!ports.size) return []
  const owners = await $.process.run(['lsof', '-a', '-p', [...ports.keys()].join(','), '-d', 'cwd', '-Fpcn'])
  if (owners.isStdoutTruncated || (owners.exitCode !== 0 && (owners.stdout || owners.stderr))) throw new Error('lsof failed')
  const found: Server[] = []
  let owner: { pid: number; command: string } | null = null
  for (const line of owners.stdout.split('\n')) {
    if (line.startsWith('p')) owner = { pid: Number(line.slice(1)), command: '' }
    else if (owner && line.startsWith('c')) owner.command = line.slice(1)
    else if (owner && line.startsWith('n')) {
      const port = ports.get(owner.pid)
      const dir = line.slice(1)
      if (port && (dir === projectRoot || dir.startsWith(`${projectRoot}/`))) found.push({ pid: owner.pid, port, command: owner.command })
    }
  }
  return found
}

// One read per tick while the pane is open; a redraw only when the list moved.
function refreshServers($: EngineInterface): Promise<void> {
  if (serverRefresh) return serverRefresh
  serverRefresh = (async () => {
    if (!projectRoot) return
    let running: Server[]
    try {
      running = await readServers($)
    } catch {
      return // lsof is missing or failed: the last answer stands
    }
    const sig = JSON.stringify(running)
    if (sig === serversKey) return
    servers = running
    serversKey = sig
    $.ui.invalidate('ui.render')
  })().finally(() => { serverRefresh = null })
  return serverRefresh
}

function startServers($: EngineInterface) {
  if (serverTimer) return
  serverTimer = $.clock.every(SERVER_TICK_MS, () => quietly(refreshServers($)))
  quietly(refreshServers($))
}

function stopServers() {
  serverTimer?.cancel()
  serverTimer = null
}

const toneOf = (left: number): Tone => (left <= 10 ? 'bad' : left <= 30 ? 'warn' : 'ok')

// One heading for all three providers: every figure under it is what is left.
const QUOTA_TITLE: QuotaPart = { text: '剩余 ', dim: true }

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
        QUOTA_TITLE,
        { text: '5小时 ' },
        { text: `${five}%`, tone: toneOf(five) },
        { text: ` (${countdownMinutes(m.remains_time ?? 0)}) · 每周 ` },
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
        QUOTA_TITLE,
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
    const windows: QuotaPart[] = []
    const now = Date.now()
    for (const l of limits) {
      const left = Math.round(100 - (l.percentage ?? 0))
      if (windows.length) windows.push({ text: ' · ' })
      windows.push({ text: `${zhipuWindowLabel(l)} ` })
      windows.push({ text: `${left}%`, tone: toneOf(left) })
      if (l.nextResetTime !== undefined) {
        const ms = l.nextResetTime - now
        // Same precision as MiniMax: minutes inside a day, hours beyond it.
        windows.push({ text: ` (${ms <= 86400000 ? countdownMinutes(ms) : countdownHours(ms)})` })
      }
    }
    // Levels come as `lite`, `pro`, `max`: the badge reads better capitalised.
    if (body.data?.level) {
      const level = body.data.level
      windows.push({ text: ` [${level[0].toUpperCase()}${level.slice(1)}]`, dim: true })
    }
    return { parts: windows.length ? [QUOTA_TITLE, ...windows] : [{ text: '无配额数据', dim: true }] }
  } catch (e) {
    return { parts: [{ text: `查询失败: ${errText(e)}`, tone: 'bad' }] }
  }
}

function setQuota(parts: QuotaPart[]) {
  quotaParts = parts
  quotaText = parts.map(p => p.text).join('')
}

async function refreshQuota($: EngineInterface, force: boolean) {
  if (quotaRefresh) {
    await quotaRefresh
    return refreshQuota($, false)
  }
  quotaRefresh = (async () => {
    const cfg = await readConfig($)
    const sig = `${cfg.baseUrl}\u0000${cfg.token}`
    // Same provider and a fresh answer: nothing to pay for.
    if (!force && sig === quotaSig && Date.now() - quotaAt < QUOTA_TTL_MS) return
    // The first read is session.start's, which read the model already; a profile
    // switched outside the terminal moves it with the settings, so read it here, not a turn later.
    if (modelSig === '') modelSig = sig
    else if (sig !== modelSig) {
      modelSig = sig
      quietly(syncModelEffort($))
    }

    // A refresh of the same provider keeps its last answer on screen; a first read or a switch does not.
    const keep = sig === quotaSig && quotaParts.length > 0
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
        if (!keep) {
          setQuota([{ text: '查询中…', dim: true }])
          $.ui.invalidate('ui.render')
        }
        const answer =
          cfg.provider === 'MiniMax'
            ? await fetchMiniMax($, cfg.token)
            : cfg.provider === 'DeepSeek'
              ? await fetchDeepSeek($, cfg.token)
              : await fetchZhipu($, cfg.token)
        const current = await readConfig($)
        if (`${current.baseUrl}\u0000${current.token}` !== sig) {
          quotaSig = ''
          return
        }
        setQuota(answer.parts)
      }
    } finally {
      quotaAt = Date.now()
      $.ui.invalidate('ui.render')
    }
  })()
  try {
    await quotaRefresh
  } finally {
    quotaRefresh = null
  }
  if (!quotaSig) await refreshQuota($, false)
}

const quietly = (p: Promise<unknown>) => {
  p.catch(() => {})
}

export const register: Register = on => {
  on('ui.render', { component: 'ToolUse' }, async ($, e, next) => {
    if ((e.props.tool !== 'Edit' && e.props.tool !== 'Write') || e.props.isRunning || e.props.isErrored || e.props.isInterrupted || e.props.isExpanded) return next(e)
    const output = e.props.output as { staged?: boolean; type?: string; filePath?: string; content?: string; structuredPatch?: { lines?: unknown }[] } | undefined
    if (!output || output.staged || !Array.isArray(output.structuredPatch)) return next(e)
    const input = e.props.input as { file_path?: unknown } | undefined
    const path = output.filePath || (typeof input?.file_path === 'string' ? input.file_path : '')
    if (!path) return next(e)
    let added = 0
    let removed = 0
    if (output.structuredPatch.length) {
      for (const hunk of output.structuredPatch) {
        if (!hunk || !Array.isArray(hunk.lines) || !hunk.lines.every(line => typeof line === 'string')) return next(e)
        for (const line of hunk.lines) {
          if (line.startsWith('+')) added++
          else if (line.startsWith('-')) removed++
        }
      }
    } else if (e.props.tool === 'Write' && output.type === 'create' && typeof output.content === 'string') {
      added = output.content ? output.content.split('\n').length - (output.content.endsWith('\n') ? 1 : 0) : 0
    } else return next(e)
    const { Box, Text } = $.ui.resolve(e)
    const name = cwd && path.startsWith(`${cwd}/`) ? path.slice(cwd.length + 1) : path
    return <Box flexDirection="row" columnGap={1}><Text color="green">●</Text><Text><Text bold>{output.type === 'create' ? 'Write' : 'Update'}</Text>({name})</Text><Text color="green" tabular>+{added}</Text><Text color="red" tabular>-{removed}</Text></Box>
  })

  on('session.start', async ($, e, next) => {
    diffMotion.clear()
    failedCounters.clear()
    gitTimer?.cancel()
    gitTimer = null
    await readGit($)
    // A reload can happen halfway through a turn, without another turn.start.
    gitTimer = $.clock.every(GIT_TICK_MS, () => quietly(refreshGit($)))
    cwd = (await $.session.cwd().catch(() => '')) || ''
    projectRoot ||= cwd
    sessionMax = false
    speed = null
    ttft = null
    effortOutput = ''
    effortMessagesKey = ''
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
    servers = []
    serversKey = ''
    return next(e)
  })

  on('session.end', ($, e, next) => {
    gitTimer?.cancel()
    gitTimer = null
    timer?.cancel()
    timer = null
    stopServers()
    return next(e)
  })

  // The stream event: the request's own model and effort, after any silent
  // downgrade for the model. The one form that loads on a streaming event.
  on('turn.step', async function* ($, e, next) {
    model = e.model
    // A numeric budget is spelled as it comes; a level is used as-is.
    effort = e.effort === undefined ? effort : String(e.effort)
    const config = await readConfig($).catch(() => null)
    const tracked = config?.provider === 'DeepSeek' ? await sessionCost($).catch(() => null) : null
    const started = await $.clock.now()
    const stream = next(e)
    // Locals, so a subagent's step ending cannot cut this one's measurement short.
    let tokens = 0
    let since: number | null = null
    try {
      for await (const chunk of stream) {
        // A subagent's speed would sit beside the main model, so only the main loop counts.
        const text = e.agentId ? '' : chunk.kind === 'text' || chunk.kind === 'thinking' ? chunk.text : chunk.kind === 'input' ? chunk.json : ''
        if (text) {
          if (since === null) since = await $.clock.now()
          tokens += estimateTokens(text)
        }
        yield chunk
      }
      const result = await stream.result
      if (since !== null) ttft = since - started
      const ended = await $.clock.now()
      if (since !== null && ended > since) {
        // A gateway that reports no usage keeps the estimate.
        speed = (result.usage?.output_tokens || tokens) / ((ended - since) / 1000)
        $.ui.invalidate('ui.render')
      }
      if (tracked) {
        const amount = result.usage ? deepseekCost(result.usage, started, await $.clock.now()) : null
        if (amount === null) tracked.cost.partial = true
        else tracked.cost.amount += amount
        saveCost($, tracked.id, tracked.cost)
        $.ui.invalidate('ui.render')
      }
      return result
    } catch (error) {
      if (tracked) {
        tracked.cost.partial = true
        saveCost($, tracked.id, tracked.cost)
        $.ui.invalidate('ui.render')
      }
      throw error
    }
  })

  on('tool.call', async ($, e, next) => {
    tools += 1
    try {
      return await next(e)
    } finally {
      quietly(refreshGit($))
    }
  })

  on('ui.fault', ($, e, next) => {
    if (e.element.startsWith('diff-')) {
      failedCounters.add(`${e.surface}:${e.component}:${e.element}`)
      $.ui.invalidate('ui.render')
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    turns += 1
    quietly(refreshGit($))
    // Reads the config every turn, so a profile switch shows up at once.
    quietly(refreshQuota($, false))
    $.ui.invalidate('ui.render')
    return next(e)
  })

  // The pane's own drawing starts the reads; closing it stops them.
  on('ui.close', { id: PANE }, ($, e, next) => {
    stopServers()
    return next(e)
  })

  on('command.run', { command: 'hud' }, async $ => {
    await $.ui.open({ id: PANE, title: 'Session' })
    return {}
  })

  on('command.run', { command: 'quota' }, async $ => {
    await refreshQuota($, true)
    await $.ui.open({ id: PANE, title: 'Session' })
    return { text: quotaText }
  })

  // A dialog command answers after `command.run` returned, and nothing redraws
  // the band when it closes: the state leaving `waiting` is the one signal
  // that the settings and the transcript have moved.
  on('session.state', ($, e, next) => {
    if (e.status === 'waiting' && e.waitingFor === 'dialog open') dialogOpen = true
    else if (dialogOpen) {
      dialogOpen = false
      quietly(syncModelEffort($))
    }
    return next(e)
  })

  // A dialog command's rows reach the transcript when it is answered, after
  // `command.run` returned: the `command` door is that moment, whatever dialog.
  on('session.append', { door: 'command' }, async ($, e, next) => {
    const r = await next(e)
    quietly(syncModelEffort($))
    return r
  })

  // The engine's settings watcher raises this when a settings file changes
  // under it — a profile switched outside the terminal — and applies the new
  // settings once the chain resolves, so the re-read waits a moment past it.
  // shortcut: one read 300 ms on; a slower apply shows at the next turn's step.
  on('classic.ConfigChange', async ($, e, next) => {
    const r = await next(e)
    $.clock.after(300, () => {
      quietly(syncModelEffort($))
      quietly(refreshQuota($, false))
    })
    return r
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

  // Two rows: the session on top, the provider's usage and the workspace under
  // it. Nothing awaits here except the engine's own usage read.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const { Box, Text, Button } = $.ui.resolve(e)
    if (!e.props.isWorking) await refreshCommandEffort($)
    const { context } = await $.session.usage()
    const figures = contextFigures(context)
    const pct = Math.round(figures.percent)
    const color = levelColor(pct)
    const now = await $.clock.now()
    const rate = speedText()
    const cost = quotaProvider === 'DeepSeek' ? await sessionCost($).catch(() => null) : null
    // The desktop draws its own type scale and spacing steps: the labels step
    // down, the groups spread and the rows centre. The terminal keeps its cells.
    const desktop = e.surface === 'desktop'
    const label = desktop ? { size: 'caption' as const } : {}
    const spread = desktop ? { alignItems: 'center' as const, columnGap: 'lg' as const } : { columnGap: 2 }
    return (
      <Box flexDirection="column" rowGap={desktop ? 'xs' : 0}>
        {/* Text glyphs break in the desktop's proportional font; the rule is terminal-only. */}
        {e.surface === 'terminal' && e.props.bodyColumns > 0 ? (
          <Text dimColor>{'─'.repeat(e.props.bodyColumns)}</Text>
        ) : null}
        <Box flexDirection="row" {...spread} flexWrap="wrap" width={e.surface === 'terminal' ? e.props.bodyColumns : undefined}>
          <Box flexDirection="row" gap={1}>
            <Text dimColor {...label}>ctx</Text>
            <Text color={color} bold tabular>{pct}%</Text>
            <Text dimColor tabular {...label}>{k(figures.tokens)}/{k(context.window)}</Text>
          </Box>
          {cost ? <Text bold tabular>{costText(cost.cost)}</Text> : null}
          {model ? (
            <Box flexDirection="row" gap={1}>
              <Text color="cyan" bold>{shortModel(model)}</Text>
              {effort ? <Text dimColor>·</Text> : null}
              {effort ? <Text color={effortColor(effort)}>{effort}</Text> : null}
            </Box>
          ) : null}
          {rate ? (
            <Box flexDirection="row" gap={1}>
              <Text tabular>{rate}</Text>
              <Text dimColor {...label}>tok/s</Text>
            </Box>
          ) : null}
          <Box flexGrow={1} />
          <Button
            key="hud"
            variant="secondary"
            label="HUD"
            // Not $.command.run('hud'): a press never reached the plugin's own command hook.
            onPress={() => $.ui.open({ id: PANE, title: 'Session' }).catch(() => $.ui.toast('HUD 面板打不开'))}
          />
          <Button
            key="commit"
            variant="secondary"
            label="Commit"
            onPress={() => $.command.run({ command: 'commit' }).catch(() => $.ui.toast('commit 命令不可用'))}
          />
        </Box>
        {/* columnGap, not gap: `gap` also spaces the lines a wrap makes. A row wraps whole items, so a figure never splits. */}
        <Box flexDirection="row" {...spread} flexWrap="wrap">
          <Box flexDirection="row" flexWrap="wrap">
            {quotaParts.length > 0 ? (
              quotaParts.map(p => (
                <Text color={p.tone ? toneColor(p.tone) : undefined} dimColor={p.dim}>{p.text}</Text>
              ))
            ) : (
              <Text dimColor>…</Text>
            )}
          </Box>
          {cwd ? <Text dimColor {...label}>📁 {cwd.replace(/^\/Users\/[^/]+/, '~')}</Text> : null}
          {branch || added > 0 || removed > 0 ? (
            <Box flexDirection="row" gap={1}>
              {branch ? <Text dimColor {...label}>{branch}{dirty ? '*' : ''}</Text> : null}
              {diffCounter($, e, 'totalAdded', added, now)}
              {diffCounter($, e, 'totalRemoved', removed, now)}
            </Box>
          ) : null}
        </Box>
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    startServers($)
    const { Box, Text, Button } = $.ui.resolve(e)
    await refreshCommandEffort($)
    const { context, rateLimits, startedAt } = await $.session.usage()
    const figures = contextFigures(context)
    const pct = Math.round(figures.percent)
    const color = levelColor(pct)
    const now = await $.clock.now()
    const rate = speedText()
    const cost = quotaProvider === 'DeepSeek' ? await sessionCost($).catch(() => null) : null
    const mins = Math.max(0, Math.round((now - startedAt) / 60000))
    const limits = rateLimits.map(r => `${r.kind} 剩${Math.round(100 - r.percentUsed)}%`).join('   ')
    // A read of the engine's own agent rows; the main loop never waits on it.
    const agents = await $.agent.list().catch(() => [])
    const tally = ['pending', 'running', 'waiting', 'idle', 'completed', 'failed', 'killed']
      .map(s => [s, agents.filter(a => a.status === s).length] as const)
      .filter(([, n]) => n > 0)
      .map(([s, n]) => `${n} ${s === 'completed' ? 'done' : s}`)
      .join(' · ')
    const serverRows = servers.map(s => ({ key: `${s.pid}:${s.port}`, text: `${s.command} :${s.port}` }))
    if (e.surface === 'desktop') {
      // No cells to line labels up in: a row is its label at the leading edge
      // and its value at the trailing one, and the figure the pane leads with
      // is set larger than the rows under it.
      const kv = (label: string, value: JSX.Element) => (
        <Box flexDirection="row" alignItems="center" justifyContent="space-between" columnGap="sm">
          <Text dimColor size="footnote">{label}</Text>
          {/* A long value shrinks and wraps; it must not push the row past the pane's edge. */}
          <Box flexDirection="row" alignItems="center" justifyContent="flex-end" gap={1} flexShrink={1} minWidth={0}>{value}</Box>
        </Box>
      )
      return (
        <Box flexDirection="column" rowGap="md">
          <Box flexDirection="column" rowGap="xs">
            {kv('context', (
              <Box flexDirection="row" alignItems="center" gap={1}>
                <Text color={color} weight="bold" tabular>{pct}%</Text>
                <Text dimColor size="footnote" tabular>{k(figures.tokens)} / {k(context.window)}</Text>
              </Box>
            ))}
            {cost ? kv('费用', <Text tabular>{costText(cost.cost)}</Text>) : null}
            {rate ? kv('速度', <Text tabular>{`${rate} tok/s`}</Text>) : null}
            {ttft !== null ? kv('TTFT', <Text tabular>{`${(ttft / 1000).toFixed(1)}s`}</Text>) : null}
            {kv('model', (
              <Box flexDirection="row" alignItems="center" gap={1}>
                <Text color="cyan">{model || 'n/a'}</Text>
                {effort ? <Text dimColor>·</Text> : null}
                {effort ? <Text color={effortColor(effort)}>{effort}</Text> : null}
              </Box>
            ))}
            {kv('activity', <Text tabular>{`${mins}m · ${turns} turns · ${tools} tools`}</Text>)}
            {tally ? kv('agents', <Text>{tally}</Text>) : null}
          </Box>
          <Box flexDirection="column" rowGap="xs">
            {kv('branch', <Text>{branch ? `${branch}${dirty ? ' (dirty)' : ''}` : 'not a repo'}</Text>)}
            {branch || added > 0 || removed > 0 ? kv('diff', (
              <Box flexDirection="row" alignItems="center" gap={1}>
                {diffCounter($, e, 'totalAdded', added, now)}
                {diffCounter($, e, 'totalRemoved', removed, now)}
              </Box>
            )) : null}
            {limits ? kv('limits', <Text>{limits}</Text>) : null}
            {serverRows.length ? kv('servers', (
              <Box flexDirection="column" alignItems="flex-end">
                {serverRows.map(s => (
                  <Box key={s.key} flexDirection="row" gap={1}>
                    <Text color="green">●</Text>
                    <Text>{s.text}</Text>
                  </Box>
                ))}
              </Box>
            )) : null}
          </Box>
          <Box flexDirection="column" rowGap="xs">
            <Text dimColor size="caption">用量</Text>
            <Box flexDirection="row" flexWrap="wrap">
              {quotaParts.map(p => (
                <Text color={p.tone ? toneColor(p.tone) : undefined} dimColor={p.dim}>{p.text}</Text>
              ))}
            </Box>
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
    }
    const rule = '─'.repeat(Math.max(12, Math.min(e.props.bodyColumns - 2, 60)))
    // A fixed-width label Box, not padded spaces: the desktop's proportional font
    // gives padded labels different widths, so the values would not line up.
    const labelCell = (text: string) => (
      <Box width={8}><Text dimColor>{text}</Text></Box>
    )
    const row = (label: string, value: string, rowColor?: string) => (
      <Box flexDirection="row" columnGap={2}>
        {labelCell(label)}
        <Text color={rowColor}>{value}</Text>
      </Box>
    )
    return (
      <Box flexDirection="column">
        {row('context', `${pct}%   ${k(figures.tokens)} / ${k(context.window)}`, color)}
        {cost ? row('费用', costText(cost.cost)) : null}
        {rate ? row('速度', `${rate} tok/s`) : null}
        {ttft !== null ? row('TTFT', `${(ttft / 1000).toFixed(1)}s`) : null}
        <Box flexDirection="row" columnGap={2}>
          {labelCell('model')}
          {/* The dot and the level hug the model; the row's columnGap would spread them. */}
          <Box flexDirection="row" gap={1}>
            <Text color="cyan">{model || 'n/a'}</Text>
            {effort ? <Text dimColor>·</Text> : null}
            {effort ? <Text color={effortColor(effort)}>{effort}</Text> : null}
          </Box>
        </Box>
        {row('activity', `${mins}m   turns ${turns}   tools ${tools}`)}
        {tally ? row('agents', tally) : null}
        {row('branch', branch ? `${branch}${dirty ? ' (dirty)' : ''}` : 'not a repo')}
        {branch || added > 0 || removed > 0 ? (
          <Box flexDirection="row" columnGap={2}>
            {labelCell('diff')}
            {diffCounter($, e, 'totalAdded', added, now)}
            {diffCounter($, e, 'totalRemoved', removed, now)}
          </Box>
        ) : null}
        {limits ? row('limits', limits) : null}
        {serverRows.length ? (
          <Box flexDirection="row" columnGap={2}>
            {labelCell('servers')}
            <Box flexDirection="column">
              {serverRows.map(s => (
                <Box key={s.key} flexDirection="row" gap={1}>
                  <Text color="green">●</Text>
                  <Text>{s.text}</Text>
                </Box>
              ))}
            </Box>
          </Box>
        ) : null}
        <Text dimColor>{rule}</Text>
        <Box flexDirection="row" columnGap={2}>
          {labelCell('用量')}
          <Box flexDirection="row">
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
