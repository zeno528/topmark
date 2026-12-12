import { expect, mock, test } from 'claude-code/testing'
import { deepseekCost } from '../hooks/deepseek-cost'

const BAND = {
  plugin: 'topmark',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isWorking: false,
    maxRows: 4,
    bodyColumns: 80,
    scroll: { offset: 0, bodyRows: 4 },
    view: {},
  },
} as const

const PANE = {
  plugin: 'topmark',
  component: 'Pane',
  requestId: 'hud',
  props: {
    title: 'Session',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 20 },
    view: {},
  },
} as const

test('file edit titles show only the changes in that edit', async ($, on) => {
  wire($, on, 'https://api.deepseek.com/anthropic')
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const props = {
    tool_use_id: 'edit-1', tool: 'Edit', input: { file_path: '/repo/a.ts' },
    isRunning: false, isErrored: false, isInterrupted: false,
    output: { structuredPatch: [{ lines: [' unchanged', '-old', '-old again', '+new', '\\ No newline at end of file'] }] },
  }
  const row = await $.ui.mount({ plugin: 'topmark', component: 'ToolUse', requestId: 'edit-1', surface: 'terminal', props })
  expect((await row.find({ type: 'Text', text: /^Update$/ }))?.text).toBeDefined()
  expect((await row.find({ type: 'Text', text: /\/repo\/a\.ts/ }))?.text).toBeDefined()
  expect((await row.find({ type: 'Text', text: /^\+1$/ }))?.props.color).toBe('green')
  expect((await row.find({ type: 'Text', text: /^-2$/ }))?.props.color).toBe('red')
  await row.redraw({ ...props, isErrored: true })
  expect(await row.find({ type: 'Text', text: /^\+1$/ })).toBeUndefined()
  await row.redraw({ ...props, isExpanded: true })
  expect(await row.find({ type: 'Text', text: /^engine$/ })).toBeDefined()
  await row.unmount()
})

test('new files count their lines without inventing an unavailable overwrite diff', async ($, on) => {
  wire($, on, 'https://api.deepseek.com/anthropic')
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const props = {
    tool_use_id: 'write-1', tool: 'Write', input: { file_path: '/repo/a.ts' },
    isRunning: false, isErrored: false, isInterrupted: false,
    output: { type: 'create', content: 'first\nsecond\n', structuredPatch: [] },
  }
  const row = await $.ui.mount({ plugin: 'topmark', component: 'ToolUse', requestId: 'write-1', surface: 'terminal', props })
  expect((await row.find({ type: 'Text', text: /^\+2$/ }))?.text).toBeDefined()
  expect((await row.find({ type: 'Text', text: /^-0$/ }))?.text).toBeDefined()
  await row.redraw({ ...props, output: { ...props.output, type: 'update' } })
  expect(await row.find({ type: 'Text', text: /^\+2$/ })).toBeUndefined()
  await row.unmount()
})

const USAGE = {
  startedAt: 0,
  context: { window: 1000000, tokens: 102400, percent: 10 },
  cost: { usd: 9.39 },
  rateLimits: [],
}

const BODIES: Record<string, unknown> = {
  minimax: {
    base_resp: { status_code: 0 },
    model_remains: [
      {
        model_name: 'general',
        remains_time: 3900000, // 1h5m
        weekly_remains_time: 388800000, // 4d12h
        current_interval_remaining_percent: 63,
        current_weekly_remaining_percent: 71,
      },
    ],
  },
  deepseek: {
    is_available: true,
    balance_infos: [
      { currency: 'CNY', total_balance: '5.57', granted_balance: '0.00', topped_up_balance: '5.57' },
    ],
  },
  bigmodel: {
    success: true,
    data: {
      level: 'pro',
      limits: [
        // The real API's shape: unit 3 = 5-hour window, unit 6 = weekly.
        { type: 'TOKENS_LIMIT', unit: 3, number: 5, percentage: 37, nextResetTime: Date.now() + 3900000 },
        { type: 'TOKENS_LIMIT', unit: 6, number: 1, percentage: 16, nextResetTime: Date.now() + 388800000 },
        { type: 'TIME_LIMIT', unit: 5, number: 1, usage: 1000, currentValue: 1 },
      ],
    },
  },
}

const gitResult = (argv: readonly string[], numstat: string, status = '## main\n') => ({
  exitCode: 0, stderr: '', isStdoutTruncated: false, isStderrTruncated: false,
  stdout: argv.includes('rev-parse') ? '/repo\n' : argv.includes('ls-files') ? '' : argv.includes('--numstat') ? numstat : status,
})

const settings = (baseUrl: string, token = 'k') => ({
  env: { ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_AUTH_TOKEN: token },
})

test('DeepSeek prices peak, off-peak, statutory holidays and model aliases', () => {
  const usage = { model: 'deepseek-flash', input_tokens: 1_000_000, cache_read_input_tokens: 1_000_000, cache_creation_input_tokens: 0, output_tokens: 1_000_000 }
  const cost = (time: string, model = usage.model) => deepseekCost({ ...usage, model }, Date.parse(time), Date.parse(time))
  expect(cost('2026-11-09T02:00:00Z')).toBe(10.04)
  expect(cost('2026-11-09T04:00:00Z')).toBe(5.02)
  expect(cost('2027-02-05T02:00:00Z')).toBe(5.02)
  expect(cost('2026-11-09T02:00:00Z', 'claude-opus-4-6')).toBe(36.3)
  expect(cost('2028-01-03T02:00:00Z')).toBeNull()
  expect(deepseekCost(usage, Date.parse('2026-11-09T03:59:00Z'), Date.parse('2026-11-09T04:01:00Z'))).toBeNull()
})

test('DeepSeek costs add per request and start at zero for a new session', async ($, on) => {
  const clock = wire($, on, 'https://api.deepseek.com/anthropic')
  mock.store(on)
  let sessionId = 'cost-test-one'
  on('session.id', () => ({ value: sessionId }))
  on('turn.step', async function* (_: any, e: any) {
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: {
      model: 'deepseek-flash', input_tokens: 1_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1_000,
    } }
  })
  await clock.set(Date.parse('2026-11-09T02:00:00Z'))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()
  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await band.find({ type: 'Text', text: /^预估 ¥0\.00$/ }))?.text).toBeDefined()
  for (let index = 0; index < 2; index++) {
    const stream = $.turn.step({ turnId: 't', index, model: 'deepseek-flash', messageCount: 1 })
    while (!(await stream.next()).done) {}
  }
  await clock.settle()
  expect((await band.find({ type: 'Text', text: /^预估 ¥0\.02$/ }))?.text).toBeDefined()
  sessionId = 'cost-test-two'
  await band.redraw()
  expect((await band.find({ type: 'Text', text: /^预估 ¥0\.00$/ }))?.text).toBeDefined()
  sessionId = 'cost-test-one'
  await band.redraw()
  expect((await band.find({ type: 'Text', text: /^预估 ¥0\.02$/ }))?.text).toBeDefined()
  await band.unmount()
})

test('a resumed DeepSeek session restores its saved estimate', async ($, on) => {
  const clock = wire($, on, 'https://api.deepseek.com/anthropic')
  mock.store(on, { 'deepseek-cost:cost-test-resumed': { amount: 0.126, partial: false } })
  on('session.id', () => ({ value: 'cost-test-resumed' }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()
  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await band.find({ type: 'Text', text: /^预估 ¥0\.13$/ }))?.text).toBeDefined()
  await band.unmount()
})

test('a session first observed after previous replies displays an estimate', async ($, on) => {
  const clock = wire($, on, 'https://api.deepseek.com/anthropic', undefined, undefined, undefined, undefined,
    () => [{ role: 'assistant', text: 'earlier', toolUses: [] }] as any)
  mock.store(on)
  on('session.id', () => ({ value: 'cost-test-old' }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()
  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await band.find({ type: 'Text', text: /^预估 ¥0\.00$/ }))?.text).toBeDefined()
  await band.unmount()
})

test('a DeepSeek request without usage keeps the estimate visible', async ($, on) => {
  const clock = wire($, on, 'https://api.deepseek.com/anthropic')
  mock.store(on)
  on('session.id', () => ({ value: 'cost-test-missing-usage' }))
  on('turn.step', async function* (_: any, e: any) {
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: null, usage: null }
  })
  await clock.set(Date.parse('2026-11-09T02:00:00Z'))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()
  const stream = $.turn.step({ turnId: 't', index: 0, model: 'deepseek-flash', messageCount: 1 })
  while (!(await stream.next()).done) {}
  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await band.find({ type: 'Text', text: /^预估 ¥0\.00$/ }))?.text).toBeDefined()
  await band.unmount()
})

test('other providers do not show a model cost', async ($, on) => {
  const clock = wire($, on, 'https://open.bigmodel.cn/api/anthropic')
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()
  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await band.find({ type: 'Text', text: /预估.*¥/ })).toBeUndefined()
  await band.unmount()
})

test('token speed shows only once a step settles on the reported usage', async ($, on) => {
  const clock = wire($, on, 'https://api.deepseek.com/anthropic')
  mock.store(on)
  on('session.id', () => ({ value: 'speed-test' }))
  on('turn.step', async function* (_: any, e: any) {
    yield { kind: 'text', index: 0, text: '中'.repeat(40) }
    yield { kind: 'thinking', index: 1, text: 'x'.repeat(40) }
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: {
      model: 'deepseek-flash', input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 80,
    } }
  })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()
  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  const stream = $.turn.step({ turnId: 't', index: 0, model: 'deepseek-flash', messageCount: 1 })
  await stream.next()
  await clock.advance(1_000)
  await stream.next()
  await band.redraw()
  // Nothing is estimated mid-stream, the way the host and DeepSeek Harness do it.
  expect(await band.find({ type: 'Text', text: /^tok\/s$/ })).toBeUndefined()
  while (!(await stream.next()).done) {}
  await clock.settle()
  await band.redraw()
  expect((await band.find({ type: 'Text', text: /^80$/ }))?.text).toBeDefined()
  expect((await band.find({ type: 'Text', text: /^tok\/s$/ }))?.text).toBeDefined()
  await band.unmount()
})

test('a rate under 10 keeps one decimal', async ($, on) => {
  const clock = wire($, on, 'https://api.deepseek.com/anthropic')
  mock.store(on)
  on('session.id', () => ({ value: 'speed-decimal' }))
  on('turn.step', async function* (_: any, e: any) {
    yield { kind: 'text', index: 0, text: 'x'.repeat(8) }
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: {
      model: 'deepseek-flash', input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 17,
    } }
  })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()
  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  const stream = $.turn.step({ turnId: 't', index: 0, model: 'deepseek-flash', messageCount: 1 })
  await stream.next()
  await clock.advance(2_000)
  while (!(await stream.next()).done) {}
  await clock.settle()
  await band.redraw()
  // 17 tokens in two seconds = 8.5 tok/s: under 10, so the decimal stays.
  expect((await band.find({ type: 'Text', text: /^8\.5$/ }))?.text).toBeDefined()
  await band.unmount()
})

test('a subagent step does not replace the main loop speed', async ($, on) => {
  const clock = wire($, on, 'https://api.deepseek.com/anthropic')
  mock.store(on)
  on('session.id', () => ({ value: 'speed-subagent' }))
  on('turn.step', async function* (_: any, e: any) {
    yield { kind: 'text', index: 0, text: 'x'.repeat(400) }
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: {
      model: 'deepseek-flash', input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: e.agentId ? 500 : 80,
    } }
  })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()
  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  const run = async (agentId?: string) => {
    const stream = $.turn.step({ turnId: 't', index: 0, model: 'deepseek-flash', messageCount: 1, ...(agentId ? { agentId } : {}) })
    await stream.next()
    await clock.advance(1_000)
    while (!(await stream.next()).done) {}
    await clock.settle()
    await band.redraw()
  }
  await run()
  expect((await band.find({ type: 'Text', text: /^80$/ }))?.text).toBeDefined()
  await run('child')
  expect((await band.find({ type: 'Text', text: /^80$/ }))?.text).toBeDefined()
  expect(await band.find({ type: 'Text', text: /^500$/ })).toBeUndefined()
  await band.unmount()
})

test('the pane shows how long the last request waited for its first token', async ($, on) => {
  const clock = wire($, on, 'https://api.deepseek.com/anthropic')
  mock.store(on)
  on('session.id', () => ({ value: 'ttft-test' }))
  on('turn.step', async function* (_: any, e: any) {
    await clock.advance(1_200)
    yield { kind: 'text', index: 0, text: 'hi' }
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: {
      model: 'deepseek-flash', input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 8,
    } }
  })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()
  const stream = $.turn.step({ turnId: 't', index: 0, model: 'deepseek-flash', messageCount: 1 })
  while (!(await stream.next()).done) {}
  await clock.settle()
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await pane.find({ type: 'Text', text: /^1\.2s$/ }))?.text).toBeDefined()
  await pane.unmount()
})

test('the band opens the HUD pane from its own button', async ($, on) => {
  let opened: string | null = null
  const clock = wire($, on, 'https://api.deepseek.com/anthropic', undefined, undefined, undefined, undefined, undefined,
    id => { opened = id })
  mock.store(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()
  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await band.find({ key: 'hud' }))?.text).toBe('HUD')
  await band.press({ key: 'hud' })
  expect(opened).toBe('hud')
  await band.unmount()
})

test('the pane counts the session agents by status', async ($, on) => {
  const clock = wire($, on, 'https://api.deepseek.com/anthropic')
  mock.store(on)
  const agent = (id: string, status: string) => ({
    id, description: id, type: 'Explore', status, kind: 'local_agent', taskStatus: 'running',
    label: id, startTime: 0, cwd: '/', tokenCount: 1_200, tokenSamples: [1_200], hasRow: true,
  })
  on('agent.list', () => ({ value: [agent('a1', 'running'), agent('a2', 'waiting'), agent('a3', 'completed')] }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await pane.find({ type: 'Text', text: /1 running · 1 waiting · 1 done/ }))?.text).toBeDefined()
  await pane.unmount()
})

// The world beneath the plugin: no session, no tool, no network.
function wire(
  $: any,
  on: any,
  baseUrl: string | (() => string),
  onFetch?: (url: string) => void | Promise<void>,
  readModel: () => string = () => 'deepseek-flash[1M]',
  readModelSettings: () => Record<string, unknown> = () => ({}),
  env: Record<string, string> = { CLAUDE_CODE_EFFORT_LEVEL: 'max' },
  readMessages: () => { role: 'user'; text: string; toolUses: [] }[] = () => [],
  onOpen?: (id: string) => void,
) {
  on('command.register', () => ({ value: {} }))
  on('ui.open', (_: any, e: any) => { onOpen?.(e.id); return { value: { isPlaced: true } } })
  on('session.start', (_, e: any) => ({ cwd: e.cwd }))
  on('session.usage', () => ({ value: USAGE }))
  on('session.model', () => ({ value: readModel() }))
  on('session.messages', () => ({ value: readMessages() }))
  // A keyed read is the whole object read, projected by the kit — so the mock
  // always answers the full merge, modelSettings included.
  on('settings.read', () => ({
    value: { ...settings(typeof baseUrl === 'function' ? baseUrl() : baseUrl), modelSettings: readModelSettings() },
  }))
  on('ui.render', (_: any, e: any) => {
    return { type: 'Text', children: ['engine'] }
  })
  const clock = mock.clock(on)
  mock.env(on, env)
  on('http.fetch', async (_: any, e: any) => {
    const url = String(e.url)
    await onFetch?.(url)
    const body = url.includes('minimax')
      ? BODIES.minimax
      : url.includes('deepseek')
        ? BODIES.deepseek
        : BODIES.bigmodel
    return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(body) } }
  })
  return clock
}

test('the band and the pane draw on every surface', async ($, on) => {
  wire($, on, 'https://api.deepseek.com/anthropic')
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  for (const surface of ['terminal', 'desktop'] as const) {
    const band = await $.ui.mount({ ...BAND, surface })
    // The session row: gauge + percent + tokens.
    expect((await band.find({ type: 'Text', text: /10%/ }))?.text).toBeDefined()
    expect((await band.find({ type: 'Text', text: /102\.4k\/1M/ }))?.text).toBeDefined()
    expect(await band.find({ type: 'Text', text: /\$9\.39/ })).toBeUndefined()
    // The effort level carries Claude Code's own colour for it.
    expect((await band.find({ type: 'Text', text: /^max$/ }))?.props.color).toBe('magenta')
    await band.unmount()

    const pane = await $.ui.mount({ ...PANE, surface })
    expect((await pane.find({ type: 'Text', text: /context/ }))?.text).toBeDefined()
    expect(await pane.find({ type: 'Text', text: /^cost\s*$/ })).toBeUndefined()
    await pane.unmount()
  }
})

test('the desktop steps its type down and the terminal keeps one size', async ($, on) => {
  wire($, on, 'https://api.deepseek.com/anthropic')
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await band.find({ type: 'Text', text: /^ctx$/ }))?.props.size).toBe('caption')
  await band.unmount()

  // Every row is a label at the leading edge and its value at the trailing one,
  // the context figure the heaviest of them.
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await pane.find({ type: 'Text', text: /^context$/ }))?.props.size).toBe('footnote')
  expect((await pane.find({ type: 'Text', text: /^10%$/ }))?.props.weight).toBe('bold')
  expect((await pane.find({ type: 'Text', text: /^102\.4k \/ 1M$/ }))?.props.size).toBe('footnote')
  await pane.unmount()

  const terminal = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await terminal.find({ type: 'Text', text: /^ctx$/ }))?.props.size).toBeUndefined()
  await terminal.unmount()
})

test('the context figures hold their last value while the engine reports none', async ($, on) => {
  wire($, on, 'https://api.deepseek.com/anthropic')
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  const context = USAGE.context as { window: number; tokens?: number; percent?: number }
  const full = { ...context }
  try {
    expect((await band.find({ type: 'Text', text: /^10%$/ }))?.text).toBeDefined()
    // Between a window's responses the engine reports nothing; the band keeps the last figures.
    delete context.tokens
    delete context.percent
    await band.redraw()
    expect((await band.find({ type: 'Text', text: /^10%$/ }))?.text).toBeDefined()
    expect((await band.find({ type: 'Text', text: /^102\.4k\/1M$/ }))?.text).toBeDefined()
    // A new reading replaces them.
    context.tokens = 50_000
    context.percent = 5
    await band.redraw()
    expect((await band.find({ type: 'Text', text: /^5%$/ }))?.text).toBeDefined()
    expect((await band.find({ type: 'Text', text: /^50k\/1M$/ }))?.text).toBeDefined()
  } finally {
    Object.assign(context, full)
  }
  await band.unmount()
})

test('/quota reads the three providers and the pane shows them', async ($, on) => {
  wire($, on, 'https://api.minimax.cn/anthropic')
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  const answer = await $.command.run({ command: 'quota', args: '' })
  expect(answer.text).toContain('剩余 5小时 63%')
  expect(answer.text).toContain('(1h5m)')
  expect(answer.text).toContain('(4d12h)')

  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  // No provider name anywhere: one heading, then the windows.
  expect(await pane.find({ type: 'Text', text: /MiniMax/ })).toBeUndefined()
  expect((await pane.find({ type: 'Text', text: /^剩余 $/ }))?.text).toBeDefined()
  // The percentage carries the tone, the label and countdown do not.
  expect((await pane.find({ type: 'Text', text: /^63%$/ }))?.props.color).toBe('green')
  expect((await pane.find({ type: 'Text', text: /^5小时 $/ }))?.props.color).toBeUndefined()
  await pane.unmount()
})

test('the current config decides which provider is queried', async ($, on) => {
  const asked: string[] = []
  wire($, on, 'https://api.deepseek.com/anthropic', url => asked.push(url))

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const answer = await $.command.run({ command: 'quota', args: '' })

  expect(answer.text).toContain('剩余 ¥5.57')
  expect(asked).toEqual(['https://api.deepseek.com/user/balance'])
})

test('a provider switch during a request discards the old answer', async ($, on) => {
  let baseUrl = 'https://api.minimax.cn/anthropic'
  const clock = wire($, on, () => baseUrl, async url => {
    if (url.includes('minimax')) await clock.sleep(1_000)
  })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()
  baseUrl = 'https://api.deepseek.com/anthropic'
  const pending = $.command.run({ command: 'quota', args: '' })
  await clock.advance(1_000)
  expect((await pending).text).toContain('剩余 ¥5.57')
})

test('a quota refresh keeps the last answer on screen', async ($, on) => {
  let slow = false
  const clock = wire($, on, 'https://api.minimax.cn/anthropic', async url => {
    if (slow && url.includes('minimax')) await clock.sleep(1_000)
  })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()
  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await band.find({ type: 'Text', text: /^63%$/ }))?.text).toBeDefined()

  slow = true
  const pending = $.command.run({ command: 'quota', args: '' })
  await band.redraw()
  // The refresh is still in flight: the old figures stay, no placeholder takes their place.
  expect((await band.find({ type: 'Text', text: /^63%$/ }))?.text).toBeDefined()
  expect(await band.find({ type: 'Text', text: /查询中/ })).toBeUndefined()
  await clock.advance(1_000)
  await pending
  await band.redraw()
  expect((await band.find({ type: 'Text', text: /^63%$/ }))?.text).toBeDefined()
  await band.unmount()
})

test('the band shows the working tree diff', async ($, on) => {
  wire($, on, 'https://api.deepseek.com/anthropic')
  on('process.run', (_: any, e: any) => ({ value: gitResult(e.argv, '12\t3\tsrc/a.ts\n4\t0\tsrc/b.ts\n', '## main...origin/main\n M src/a.ts\n') }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await band.find({ in: 'diff-totalAdded', type: 'Text', text: /^\+16$/ }))?.text).toBeDefined()
  expect((await band.find({ in: 'diff-totalRemoved', type: 'Text', text: /^-3$/ }))?.text).toBeDefined()
  await band.unmount()
})

test('the model field follows a mid-session switch at once', async ($, on) => {
  let current = 'deepseek-flash[1M]'
  wire($, on, 'https://api.deepseek.com/anthropic', undefined, () => current)
  on('command.run', (_: any, e: any) => ({ text: '' }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  // The switch lands via a command, as `/model` lands; the band must show the
  // new model without a turn running first.
  current = 'glm-4.7[1M]'
  await $.command.run({ command: 'model', args: current })

  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await band.find({ type: 'Text', text: /^glm-4\.7$/ }))?.text).toBeDefined()
  await band.unmount()
})

test('the effort field follows a mid-session switch at once', async ($, on) => {
  let current = 'deepseek-flash[1M]'
  let effortLevel = 'max'
  wire(
    $,
    on,
    'https://api.deepseek.com/anthropic',
    undefined,
    () => current,
    () => ({ 'glm-4.7': { effortLevel } }),
    {},
  )
  on('command.run', (_: any, e: any) => ({ text: '' }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  // The switch lands in the settings' modelSettings, keyed without the [1M]
  // suffix the session's model id carries; the band must show the new level
  // without a turn running first.
  current = 'glm-4.7[1M]'
  effortLevel = 'xhigh'
  await $.command.run({ command: 'model', args: current })

  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  const level = await band.find({ type: 'Text', text: /^xhigh$/ })
  expect(level?.text).toBeDefined()
  expect(level?.props.color).toBe('magentaBright')
  await band.unmount()
})

test('the band reads the level the settings key by the lower-cased model id', async ($, on) => {
  // What settings.json holds: the engine keys modelSettings lower-cased, while
  // the session reports the id as the model spells it, with its [1M] suffix.
  wire($, on, 'https://api.deepseek.com/anthropic', undefined, () => 'MiniMax-M3.1-Flash[1M]',
    () => ({ 'minimax-m3.1-flash': { effortLevel: 'xhigh' } }), {})
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  const level = await band.find({ type: 'Text', text: /^xhigh$/ })
  expect(level?.text).toBeDefined()
  expect(level?.props.color).toBe('magentaBright')
  await band.unmount()
})

test('a dialog closing re-reads the model and its effort', async ($, on) => {
  let current = 'deepseek-flash[1M]'
  let effortLevel = 'high'
  wire($, on, 'https://api.deepseek.com/anthropic', undefined, () => current,
    () => ({ 'deepseek-flash': { effortLevel }, 'glm-4.7': { effortLevel } }), {})
  on('session.state', (_: any, e: any) => ({ status: e.status }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  // `/model` and `/effort` answer after command.run returned: the settings move
  // only when the dialog closes.
  await $.session.state({ status: 'waiting', waitingFor: 'dialog open' })
  current = 'glm-4.7[1M]'
  effortLevel = 'xhigh'
  await $.session.state({ status: 'idle' })

  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await band.find({ type: 'Text', text: /^glm-4\.7$/ }))?.text).toBeDefined()
  expect((await band.find({ type: 'Text', text: /^xhigh$/ }))?.text).toBeDefined()
  await band.unmount()
})

test("a command's row landing re-reads the model and its effort", async ($, on) => {
  let current = 'deepseek-flash[1M]'
  let effortLevel = 'high'
  const clock = wire($, on, 'https://api.deepseek.com/anthropic', undefined, () => current,
    () => ({ 'deepseek-flash': { effortLevel }, 'glm-4.7': { effortLevel } }), {})
  mock.session(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  // `/model` answers after command.run returned; the engine files its rows
  // under the `command` door when the pick is made.
  current = 'glm-4.7[1M]'
  effortLevel = 'xhigh'
  await $.session.append({
    message: {
      type: 'user',
      content: [{ type: 'text', text: '<local-command-stdout>Set model to glm-4.7 with xhigh effort</local-command-stdout>' }],
    },
    // The engine pins both; a test's own append has to name them.
    door: 'command',
    origin: { kind: 'composer' },
    uuid: 'command-row-1',
  })
  await clock.settle()

  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await band.find({ type: 'Text', text: /^glm-4\.7$/ }))?.text).toBeDefined()
  expect((await band.find({ type: 'Text', text: /^xhigh$/ }))?.text).toBeDefined()
  await band.unmount()
})

test('a switched profile re-reads the model without waiting for a turn', async ($, on) => {
  let baseUrl = 'https://api.minimaxi.com/anthropic'
  let current = 'MiniMax-M3.1-Flash[1M]'
  const clock = wire($, on, () => baseUrl, undefined, () => current,
    () => ({ 'minimax-m3.1-flash': { effortLevel: 'xhigh' }, 'deepseek-flash': { effortLevel: 'high' } }), {})
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()
  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await band.find({ type: 'Text', text: /^MiniMax-M3\.1-Flash$/ }))?.text).toBeDefined()
  expect((await band.find({ type: 'Text', text: /^xhigh$/ }))?.text).toBeDefined()

  // The profile switcher rewrites settings.json outside the terminal; the quota tick is the first to see it.
  baseUrl = 'https://api.deepseek.com/anthropic'
  current = 'deepseek-flash[1M]'
  await clock.advance(30_000)
  await clock.settle()
  await band.redraw()
  expect((await band.find({ type: 'Text', text: /^deepseek-flash$/ }))?.text).toBeDefined()
  expect((await band.find({ type: 'Text', text: /^high$/ }))?.text).toBeDefined()
  await band.unmount()
})

test('a settings file changed outside the terminal is followed at once', async ($, on) => {
  let baseUrl = 'https://api.minimaxi.com/anthropic'
  let current = 'MiniMax-M3.1-Flash[1M]'
  const clock = wire($, on, () => baseUrl, undefined, () => current,
    () => ({ 'minimax-m3.1-flash': { effortLevel: 'xhigh' }, 'deepseek-flash': { effortLevel: 'high' } }), {})
  on('classic.ConfigChange', () => ({}))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()
  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await band.find({ type: 'Text', text: /^MiniMax-M3\.1-Flash$/ }))?.text).toBeDefined()

  // The profile switcher rewrites settings.json; the engine's watcher raises
  // ConfigChange, and the band follows without the 30 s quota tick.
  baseUrl = 'https://api.deepseek.com/anthropic'
  current = 'deepseek-flash[1M]'
  await $.classic.ConfigChange({ source: 'user_settings', file_path: '/home/u/.claude/settings.json' })
  await clock.advance(500)
  await clock.settle()
  await band.redraw()
  expect((await band.find({ type: 'Text', text: /^deepseek-flash$/ }))?.text).toBeDefined()
  expect((await band.find({ type: 'Text', text: /^high$/ }))?.text).toBeDefined()
  // The band names no provider; the heading and the figures follow the switch.
  expect(await band.find({ type: 'Text', text: /^DeepSeek/ })).toBeUndefined()
  expect((await band.find({ type: 'Text', text: /^¥5\.57$/ }))?.text).toBeDefined()
  await band.unmount()
})

test('the band shows the engine default before the first turn', async ($, on) => {
  // Nothing sets a level: the engine sends the model's default and its own
  // chip reads High, so the band shows `high` until a turn reports one.
  wire($, on, 'https://api.deepseek.com/anthropic', undefined, undefined, undefined, {})
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  const level = await band.find({ type: 'Text', text: /^high$/ })
  expect(level?.text).toBeDefined()
  expect(level?.props.color).toBe('blue')
  await band.unmount()
})

test('the effort env var outranks the per-model setting, as in the engine', async ($, on) => {
  wire(
    $,
    on,
    'https://api.deepseek.com/anthropic',
    undefined,
    () => 'deepseek-flash[1M]',
    () => ({ 'deepseek-flash': { effortLevel: 'xhigh' } }),
  )
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await band.find({ type: 'Text', text: /^max$/ }))?.props.color).toBe('magenta')
  expect(await band.find({ type: 'Text', text: /^xhigh$/ })).toBeUndefined()
  await band.unmount()
})

test('diff refreshes during tools and keeps following external edits after completion', async ($, on) => {
  const clock = wire($, on, 'https://api.deepseek.com/anthropic')
  let numstat = '7\t2\tsrc/a.ts\n'
  let reads = 0
  on('process.run', (_: any, e: any) => {
    if (e.argv.includes('--numstat')) reads += 1
    return { value: gitResult(e.argv, numstat) }
  })
  on('turn.start', (_: any, e: any) => ({ turnId: e.turnId }))
  on('turn.complete', (_: any, e: any) => ({ text: e.answer }))
  on('tool.call', async () => {
    await clock.sleep(5_000)
    numstat = '23\t6\tsrc/a.ts\n'
    return { result: {}, text: 'done' }
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.turn.start({ text: 'work', turnId: 't1' })
  const band = await $.ui.mount({ ...BAND, props: { ...BAND.props, isWorking: true }, surface: 'terminal' })
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const running = $.tool.call({ tool: 'Bash', command: 'work' })
  await clock.settle()

  // Files change before the long-running tool has returned.
  numstat = '19\t5\tsrc/a.ts\n'
  await clock.advance(2_000)
  for (const view of [band, pane]) {
    await view.advance(300)
    expect((await view.find({ in: 'diff-totalAdded', type: 'Text', text: /^\+19$/ }))?.text).toBeDefined()
    expect((await view.find({ in: 'diff-totalRemoved', type: 'Text', text: /^-5$/ }))?.text).toBeDefined()
  }

  // A subagent's work lands in the same tree: the totals follow it.
  await $.turn.start({ text: 'child', turnId: 'child', agentId: 'child' })
  await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, reason: 'answer', turnId: 'child', agentId: 'child' })
  numstat = '20\t5\tsrc/a.ts\n'
  await clock.advance(2_000)
  await band.advance(300)
  expect((await band.find({ in: 'diff-totalAdded', type: 'Text', text: /^\+20$/ }))?.text).toBeDefined()

  // The tool finishes between polling ticks and refreshes immediately.
  await clock.advance(1_000)
  await running
  await band.advance(300)
  expect((await band.find({ in: 'diff-totalAdded', type: 'Text', text: /^\+23$/ }))?.text).toBeDefined()

  await $.turn.complete({ answer: 'done', durationMs: 5_000, isAborted: false, reason: 'answer', turnId: 't1' })
  await band.redraw({ ...BAND.props, isWorking: false })
  numstat = '24\t6\tsrc/a.ts\n'
  await clock.advance(2_000)
  await band.advance(300)
  expect((await band.find({ in: 'diff-totalAdded', type: 'Text' }))?.text).toBe('+24')
  expect((await band.find({ in: 'diff-totalRemoved', type: 'Text' }))?.text).toBe('-6')
  await band.unmount()
  await pane.unmount()
})

test('new files refresh while the session runs and staging never double counts them', async ($, on) => {
  const clock = wire($, on, 'https://api.deepseek.com/anthropic')
  let newLines = 3
  let staged = false
  on('process.run', (_: any, e: any) => {
    const argv = e.argv as string[]
    const result = gitResult(argv, '')
    if (!argv.includes('rev-parse')) expect(e.init.cwd).toBe('/repo')
    if (argv.includes('ls-files')) {
      result.stdout = `${staged ? '' : 'new file.ts\0'}new\nline.ts\0image.bin\0`
    } else if (argv.includes('--no-index')) {
      const path = argv[argv.length - 1]
      result.exitCode = 1 // Git's normal result when new lines were found.
      result.stdout = path === 'image.bin' ? '-\t-\timage.bin\n' :
        `${path === 'new file.ts' ? newLines : 5}\t0\tnew-file\n`
    } else if (argv.includes('--numstat')) {
      expect(argv).toContain('HEAD')
      result.stdout = `4\t2\ttracked.ts\n${staged ? `${newLines}\t0\tnew file.ts\n` : ''}`
    }
    return { value: result }
  })
  await $.session.start({ cwd: '/repo/subdir', surface: 'terminal', isInteractive: true })
  // A reload has no turn.start; the UI's working flag may still read false.
  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await band.find({ in: 'diff-totalAdded', type: 'Text' }))?.text).toBe('+12')
  newLines = 7
  await clock.advance(2_000)
  await band.advance(300)
  expect((await band.find({ in: 'diff-totalAdded', type: 'Text' }))?.text).toBe('+16')
  expect((await band.find({ in: 'diff-totalRemoved', type: 'Text' }))?.text).toBe('-2')
  staged = true
  await clock.advance(2_000)
  await band.advance(300)
  expect((await band.find({ in: 'diff-totalAdded', type: 'Text' }))?.text).toBe('+16')
  await band.redraw({ ...BAND.props, isWorking: false })
  await band.unmount()
})

test('a repository before its first commit counts both staged and untracked text', async ($, on) => {
  wire($, on, 'https://api.deepseek.com/anthropic')
  on('process.run', (_: any, e: any) => {
    const argv = e.argv as string[]
    const result = gitResult(argv, '')
    if (argv.includes('HEAD')) result.exitCode = 128
    else if (argv.includes('status')) result.stdout = '## No commits yet on main\n'
    else if (argv.includes('ls-files')) {
      result.stdout = argv.includes('--cached') ? 'staged.ts\0new.ts\0new.ts\0' : 'new.ts\0'
    } else if (argv.includes('--no-index')) {
      result.exitCode = 1
      result.stdout = `${argv[argv.length - 1] === 'staged.ts' ? 2 : 3}\t0\tfile\n`
    }
    return { value: result }
  })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await band.find({ in: 'diff-totalAdded', type: 'Text' }))?.text).toBe('+5')
  await band.unmount()
})

test('a failed or truncated git diff is not reported as a clean repository', async ($, on) => {
  wire($, on, 'https://api.deepseek.com/anthropic')
  on('process.run', (_: any, e: any) => {
    const result = gitResult(e.argv, '10\t2\tfile\n')
    if (e.argv.includes('--numstat')) result.isStdoutTruncated = true
    return { value: result }
  })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await band.find({ type: 'Text', text: /^main/ })).toBeUndefined()
  await band.unmount()
})

test('a failed git read keeps the last figures', async ($, on) => {
  const clock = wire($, on, 'https://api.deepseek.com/anthropic')
  let broken = false
  on('process.run', (_: any, e: any) => {
    const result = gitResult(e.argv, '12\t3\tsrc/a.ts\n', '## main...origin/main\n M src/a.ts\n')
    if (broken && e.argv.includes('--numstat')) result.isStdoutTruncated = true
    return { value: result }
  })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await band.find({ type: 'Text', text: /^main/ }))?.text).toBeDefined()
  expect((await band.find({ in: 'diff-totalAdded', type: 'Text' }))?.text).toBe('+12')

  broken = true
  await clock.advance(2_000)
  await band.redraw()
  expect((await band.find({ type: 'Text', text: /^main/ }))?.text).toBeDefined()
  expect((await band.find({ in: 'diff-totalAdded', type: 'Text' }))?.text).toBe('+12')
  await band.unmount()
})

test('a recreated file replaces its staged deletion in the net diff', async ($, on) => {
  wire($, on, 'https://api.deepseek.com/anthropic')
  on('process.run', (_: any, e: any) => {
    const argv = e.argv as string[]
    const result = gitResult(argv, '')
    if (argv[0] === 'sh') result.stdout = '0\t0\ta\n'
    else if (argv.includes('ls-files')) result.stdout = 'a\0'
    else if (argv.includes('--diff-filter=D')) result.stdout = 'a\0'
    else if (argv.includes('--numstat')) result.stdout = '0\t2\ta\n'
    return { value: result }
  })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await band.find({ in: 'diff-totalAdded', type: 'Text' }))?.text).toBe('+0')
  expect((await band.find({ in: 'diff-totalRemoved', type: 'Text' }))?.text).toBe('-0')
  await band.unmount()
})

test('a failed tool still refreshes changes it made', async ($, on) => {
  wire($, on, 'https://api.deepseek.com/anthropic')
  let numstat = ''
  on('process.run', (_: any, e: any) => ({ value: gitResult(e.argv, numstat) }))
  on('tool.call', () => {
    numstat = '8\t1\tsrc/a.ts\n'
    throw new Error('tool failed after writing')
  })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  try {
    await $.tool.call({ tool: 'Bash', command: 'work' })
  } catch {}
  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await band.find({ in: 'diff-totalAdded', type: 'Text', text: /^\+8$/ }))?.text).toBeDefined()
  await band.unmount()
})

test('a slow git refresh does not hold up a completed tool', async ($, on) => {
  const clock = wire($, on, 'https://api.deepseek.com/anthropic')
  let slow = false
  on('process.run', async (_: any, e: any) => {
    if (slow) await clock.sleep(1_000)
    return { value: gitResult(e.argv, '') }
  })
  on('tool.call', () => ({ result: {}, text: 'done' }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  slow = true
  const result = await $.tool.call({ tool: 'Bash', command: 'work' })
  expect(result.text).toBe('done')
  slow = false
  await clock.advance(1_000)
})

test('terminal counters animate and retarget from the visible value', async ($, on) => {
  const clock = wire($, on, 'https://api.deepseek.com/anthropic')
  let count = 0
  let reads = 0
  on('process.run', (_: any, e: any) => {
    reads += 1
    return { value: gitResult(e.argv, `${count}\t0\ta.ts\n`) }
  })
  on('tool.call', () => ({ result: {}, text: 'done' }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  const shown = async () => Number((await band.find({ in: 'diff-totalAdded', type: 'Text' }))?.text)
  expect(await shown()).toBe(0)

  count = 100
  await $.tool.call({ tool: 'Bash', command: 'work' })
  await clock.settle()
  expect(await shown()).toBe(0)
  const afterRead = reads
  await band.advance(150)
  const middle = await shown()
  expect(middle).toBeGreaterThan(0)
  expect(middle).toBeLessThan(100)
  expect(reads).toBe(afterRead)

  // Reverse direction before the first animation has finished.
  count = 10
  await $.tool.call({ tool: 'Bash', command: 'work' })
  await clock.settle()
  expect(await shown()).toBe(middle)
  await band.advance(300)
  expect(await shown()).toBe(10)
  await band.advance(900)
  expect(await shown()).toBe(10)

  // Undoing everything counts back down to zero.
  count = 0
  await $.tool.call({ tool: 'Bash', command: 'undo' })
  await clock.settle()
  await band.advance(300)
  expect(await shown()).toBe(0)
  await band.unmount()
})

test('desktop digits roll only on changes, respect reduced motion, and settle on zero', async ($, on) => {
  const clock = wire($, on, 'https://api.deepseek.com/anthropic')
  let count = 9
  on('process.run', (_: any, e: any) => ({ value: gitResult(e.argv, `${count}\t0\ta.ts\n`) }))
  on('tool.call', () => ({ result: {}, text: 'done' }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  const digit = () => band.find({ type: 'Svg' })
  expect(String((await digit())?.props.source)).not.toContain('animateTransform')

  count = 10
  await $.tool.call({ tool: 'Bash', command: 'work' })
  const changed = (await digit())!
  expect(changed.props.alt).toBe('+10')
  expect(changed.props.isInteractive).toBe(true)
  expect(String(changed.props.source)).toContain('animateTransform')
  expect(String(changed.props.source)).toContain('prefers-reduced-motion:reduce')
  await band.redraw()
  expect((await digit())?.props.source).toBe(changed.props.source)

  await clock.advance(300)
  await band.redraw()
  expect(String((await digit())?.props.source)).not.toContain('animateTransform')
  count = 0
  await $.tool.call({ tool: 'Bash', command: 'undo' })
  expect((await digit())?.props.alt).toBe('+0')
  expect(String((await digit())?.props.source)).toContain('to="0 20"')
  await band.unmount()

  // A newly opened pane shows the current value, without replaying old changes.
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(String((await pane.find({ type: 'Svg' }))?.props.source)).not.toContain('animateTransform')
  await pane.unmount()
})

test('Zhipu shows a capitalised level and no run count', async ($, on) => {
  wire($, on, 'https://open.bigmodel.cn/api/anthropic')
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  const answer = await $.command.run({ command: 'quota', args: '' })
  // The same row shape as MiniMax: labelled windows with countdowns.
  expect(answer.text).toContain('5小时 63% (1h5m)')
  expect(answer.text).toContain('每周 84% (4d12h)')
  expect(answer.text).toContain('[Pro]')
  expect(answer.text).not.toContain('次')
})

test('the band shows the active provider usage', async ($, on) => {
  wire($, on, 'https://api.deepseek.com/anthropic')
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  // Only the figure is coloured; the words around it are not.
  const amount = await band.find({ type: 'Text', text: /^¥5\.57$/ })
  expect(amount?.props.color).toBe('green')
  expect((await band.find({ type: 'Text', text: /^剩余 $/ }))?.props.color).toBeUndefined()
  await band.unmount()
})

for (const command of ['effort', 'model']) {
  test(`${command}: session-only max refreshes and survives unrelated commands`, async ($, on) => {
    let effortLevel = 'high'
    let output = ''
    const messages: { role: 'user'; text: string; toolUses: [] }[] = []
    wire($, on, 'https://api.deepseek.com/anthropic', undefined, undefined,
      () => ({ 'deepseek-flash': { effortLevel } }), {}, () => messages)
    // Real panel commands return a ref, without text; the transcript lands later.
    on('command.run', () => ({ ref: 1 }))
    on('turn.complete', (_: any, e: any) => ({ text: e.answer }))
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    await $.turn.complete({ answer: '你好', durationMs: 1, isAborted: false, reason: 'answer', turnId: 't1' })

    for (const nextLevel of ['max', 'low', 'max', 'medium', 'max', 'high', 'max', 'xhigh', 'max', 'auto']) {
      // The engine never persists max; its settings keep the previous level.
      if (nextLevel !== 'max') effortLevel = nextLevel === 'auto' ? 'high' : nextLevel
      output = nextLevel === 'auto'
        ? 'Effort level set to auto'
        : command === 'effort'
          ? `Set effort level to ${nextLevel} (this session only): description`
          : `Set model to deepseek-flash with ${nextLevel} effort`
      await $.command.run({ command, args: '' })
      messages.push(
        { role: 'user', text: `<command-name>/${command}</command-name>`, toolUses: [] },
        { role: 'user', text: `<local-command-stdout>${output}</local-command-stdout>`, toolUses: [] },
      )
      const immediate = await $.ui.mount({ ...BAND, surface: 'terminal' })
      const expected = nextLevel === 'auto' ? 'high' : nextLevel
      expect((await immediate.find({ type: 'Text', text: new RegExp(`^${expected}$`) }))?.text).toBeDefined()
      await immediate.unmount()
      output = ''
      await $.command.run({ command: 'status', args: '' })

      for (const view of [BAND, PANE]) {
        const mounted = await $.ui.mount({ ...view, surface: 'terminal' })
        const expected = nextLevel === 'auto' ? 'high' : nextLevel
        expect((await mounted.find({ type: 'Text', text: new RegExp(`^${expected}$`) }))?.text).toBeDefined()
        await mounted.unmount()
      }
    }
  })
}

test('the pane lists the project servers that listen, drops them once they end, and stops reading when the session ends', async ($, on) => {
  const clock = wire($, on, 'https://api.deepseek.com/anthropic')
  mock.store(on)
  on('session.end', () => ({ sessionId: 'servers-test' }))
  // pid 100 listens from inside the project; pid 200 from somewhere else.
  let listing = 'p100\nf10\nn*:5173\np200\nf11\nn127.0.0.1:3000\n'
  let owners = 'p100\ncnode\nfcwd\nn/repo/web\np200\ncpython3\nfcwd\nn/elsewhere\n'
  let reads = 0
  on('process.run', (_: any, e: any) => {
    if (e.argv[0] !== 'lsof') return { value: gitResult(e.argv, '') }
    reads += 1
    return {
      value: {
        exitCode: 0, stderr: '', isStdoutTruncated: false, isStderrTruncated: false,
        stdout: e.argv.includes('cwd') ? owners : listing,
      },
    }
  })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })

  // Drawing the pane starts the reads; only the listener inside the project shows.
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await clock.settle()
  await pane.redraw()
  expect((await pane.find({ type: 'Text', text: /^node :5173$/ }))?.text).toBeDefined()
  // Only the dot is coloured: the rest of the row stays plain.
  expect((await pane.find({ type: 'Text', text: /^●$/ }))?.props.color).toBe('green')
  expect((await pane.find({ type: 'Text', text: /^node :5173$/ }))?.props.color).toBeUndefined()
  expect(await pane.find({ type: 'Text', text: /python3/ })).toBeUndefined()

  // It ends: the row goes at the next read, and nothing is left behind for it.
  listing = ''
  await clock.advance(3_000)
  await clock.settle()
  await pane.redraw()
  expect(await pane.find({ type: 'Text', text: /node/ })).toBeUndefined()
  expect(await pane.find({ type: 'Text', text: /已结束/ })).toBeUndefined()
  await pane.unmount()

  // The session ends: nothing reads the machine any more.
  await $.session.end({ reason: 'other' } as any)
  const before = reads
  await clock.advance(9_000)
  await clock.settle()
  expect(reads).toBe(before)

  // A new session in the same project starts from what listens now: no history.
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const again = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await clock.settle()
  await again.redraw()
  expect(await again.find({ type: 'Text', text: /node/ })).toBeUndefined()

  // Started again under a new pid: one row.
  listing = 'p300\nf12\nn*:5173\n'
  owners = 'p300\ncnode\nfcwd\nn/repo/web\n'
  await clock.advance(3_000)
  await clock.settle()
  await again.redraw()
  expect((await again.find({ type: 'Text', text: /^node :5173$/ }))?.text).toBeDefined()
  await again.unmount()
})

