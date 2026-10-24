import { expect, mock, test } from 'claude-code/testing'

const BAND = {
  plugin: 'session-hud',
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
  plugin: 'session-hud',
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

const USAGE = {
  startedAt: 0,
  context: { window: 1000000, tokens: 102400, percent: 10 },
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

const settings = (baseUrl: string, token = 'k') => ({
  env: { ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_AUTH_TOKEN: token },
})

// The world beneath the plugin: no session, no tool, no network.
function wire(
  $: any,
  on: any,
  baseUrl: string,
  onFetch?: (url: string) => void,
  readModel: () => string = () => 'deepseek-flash[1M]',
  readModelSettings: () => Record<string, unknown> = () => ({}),
) {
  on('command.register', () => ({ value: {} }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e: any) => ({ cwd: e.cwd }))
  on('session.usage', () => ({ value: USAGE }))
  on('session.model', () => ({ value: readModel() }))
  // A keyed read is the whole object read, projected by the kit — so the mock
  // always answers the full merge, modelSettings included.
  on('settings.read', () => ({
    value: { ...settings(baseUrl), modelSettings: readModelSettings() },
  }))
  on('ui.render', (_: any, e: any) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })
  mock.clock(on)
  mock.env(on, { CLAUDE_CODE_EFFORT_LEVEL: 'max' })
  on('http.fetch', (_: any, e: any) => {
    const url = String(e.url)
    onFetch?.(url)
    const body = url.includes('minimax')
      ? BODIES.minimax
      : url.includes('deepseek')
        ? BODIES.deepseek
        : BODIES.bigmodel
    return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(body) } }
  })
}

test('the band and the pane draw on every surface', async ($, on) => {
  wire($, on, 'https://api.deepseek.com/anthropic')
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  for (const surface of ['terminal', 'desktop'] as const) {
    const band = await $.ui.mount({ ...BAND, surface })
    // The session row: gauge + percent + tokens.
    expect((await band.find({ type: 'Text', text: /10%/ }))?.text).toBeDefined()
    expect((await band.find({ type: 'Text', text: /102\.4k\/1M/ }))?.text).toBeDefined()
    // The effort level carries Claude Code's own colour for it.
    expect((await band.find({ type: 'Text', text: /^max$/ }))?.props.color).toBe('magenta')
    await band.unmount()

    const pane = await $.ui.mount({ ...PANE, surface })
    expect((await pane.find({ type: 'Text', text: /context/ }))?.text).toBeDefined()
    await pane.unmount()
  }
})

test('/quota reads the three providers and the pane shows them', async ($, on) => {
  wire($, on, 'https://api.minimax.cn/anthropic')
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  const answer = await $.command.run({ command: 'quota', args: '' })
  expect(answer.text).toContain('MiniMax: 5小时 剩63%')
  expect(answer.text).toContain('(1h5m)')
  expect(answer.text).toContain('(4d12h)')

  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await pane.find({ type: 'Text', text: /MiniMax/ }))?.text).toBeDefined()
  // The percentage carries the tone, the label and countdown do not.
  expect((await pane.find({ type: 'Text', text: /^63%$/ }))?.props.color).toBe('green')
  expect((await pane.find({ type: 'Text', text: /^5小时 剩$/ }))?.props.color).toBeUndefined()
  await pane.unmount()
})

test('the current config decides which provider is queried', async ($, on) => {
  const asked: string[] = []
  wire($, on, 'https://api.deepseek.com/anthropic', url => asked.push(url))

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const answer = await $.command.run({ command: 'quota', args: '' })

  expect(answer.text).toContain('DeepSeek: 余额 ¥5.57')
  expect(asked).toEqual(['https://api.deepseek.com/user/balance'])
})

test('the band shows the working tree diff', async ($, on) => {
  wire($, on, 'https://api.deepseek.com/anthropic')
  on('process.run', (_: any, e: any) => {
    const argv = e.argv as string[]
    const stdout = argv.includes('--numstat')
      ? '12\t3\tsrc/a.ts\n4\t0\tsrc/b.ts\n' // 16 added, 3 removed
      : '## main...origin/main\n M src/a.ts\n'
    return { value: { exitCode: 0, stdout, stderr: '' } }
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await band.find({ type: 'Text', text: /^\+16$/ }))?.text).toBeDefined()
  expect((await band.find({ type: 'Text', text: /^-3$/ }))?.text).toBeDefined()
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
  )
  on('command.run', (_: any, e: any) => ({ text: '' }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  // The switch lands in the settings' modelSettings, keyed without the [1M]
  // suffix the session's model id carries; the band must show the new level
  // without a turn running first, and it outranks the env var's 'max'.
  current = 'glm-4.7[1M]'
  effortLevel = 'xhigh'
  await $.command.run({ command: 'model', args: current })

  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  const level = await band.find({ type: 'Text', text: /^xhigh$/ })
  expect(level?.text).toBeDefined()
  expect(level?.props.color).toBe('magentaBright')
  await band.unmount()
})

test('the round diff clears when a new round begins', async ($, on) => {
  wire($, on, 'https://api.deepseek.com/anthropic')
  let numstat = '0\t0\tsrc/a.ts\n'
  on('process.run', (_: any, e: any) => {
    const argv = e.argv as string[]
    const stdout = argv.includes('--numstat') ? numstat : '## main...origin/main\n'
    return { value: { exitCode: 0, stdout, stderr: '' } }
  })
  on('turn.start', (_: any, e: any) => ({ turnId: e.turnId }))
  on('turn.complete', (_: any, e: any) => ({ text: e.answer }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  // Round 1: 16 added and 3 removed land during the round.
  await $.turn.start({ text: 'round 1', turnId: 't1' })
  numstat = '12\t3\tsrc/a.ts\n4\t0\tsrc/b.ts\n'
  await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, reason: 'answer', turnId: 't1' })

  const band1 = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await band1.find({ type: 'Text', text: /^\+16$/ }))?.text).toBeDefined()
  expect((await band1.find({ type: 'Text', text: /^↻$/ }))?.text).toBeDefined()
  await band1.unmount()

  // Round 2 begins: the round diff is cleared before any new work lands.
  await $.turn.start({ text: 'round 2', turnId: 't2' })
  const mid = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await mid.find({ type: 'Text', text: /^↻$/ })).toBeUndefined()
  await mid.unmount()

  // 5 more lines added and 1 more removed: tree 21/4, this round alone 5/1.
  numstat = '17\t4\tsrc/a.ts\n4\t0\tsrc/b.ts\n'
  await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, reason: 'answer', turnId: 't2' })

  const band2 = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await band2.find({ type: 'Text', text: /^\+21$/ }))?.text).toBeDefined()
  expect((await band2.find({ type: 'Text', text: /^\+5$/ }))?.text).toBeDefined()
  expect((await band2.find({ type: 'Text', text: /^-1$/ }))?.text).toBeDefined()
  await band2.unmount()
})

test('Zhipu shows a capitalised level and no run count', async ($, on) => {
  wire($, on, 'https://open.bigmodel.cn/api/anthropic')
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  const answer = await $.command.run({ command: 'quota', args: '' })
  // The same row shape as MiniMax: labelled windows with countdowns.
  expect(answer.text).toContain('5小时 剩63% (1h5m)')
  expect(answer.text).toContain('每周 剩84% (4d12h)')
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
  expect((await band.find({ type: 'Text', text: /^余额 $/ }))?.props.color).toBeUndefined()
  await band.unmount()
})
