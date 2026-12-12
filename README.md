# topmark

English | [中文](README.zh.md)

A mod for Claude Code. It draws a two-row heads-up display above the prompt
and a `/hud` pane, so you can see how much context you have left, which model
is in use and which branch you are on without
leaving the terminal. A `/quota` command queries the provider's own usage API.

## What it shows

Above the prompt, two rows under a dim rule:

```
──────────────────────────────────────
ctx 42% 84k/200k   MiniMax-M3.1-Flash · max   31 tok/s
剩余 5小时 78% (30m) · 每周 53% (15h)   📁 ~/project   feature/x* +16 -3
```

- `ctx` — the context window's fill, green under 60%, yellow to 85%, red above.
  The engine reports no figures between a window's responses; the last ones
  stay on screen instead of flashing zero.
- `预估 ¥0.02` — the current session's DeepSeek model token cost, rounded only
  for display. Each new session starts at zero; a resumed session restores its
  recorded total. Other providers do not show a cost. Search/Fetch charges are
  excluded, and the provider row separately shows the account balance.
- The estimate uses DeepSeek's published Flash and Pro rates, Beijing peak
  hours and statutory holidays for 2026–2027. Dates outside that range, calls
  crossing a peak boundary, missing usage, and sessions first seen after work
  has already started may leave the estimate incomplete. Rates and holidays need updating
  when the official rules change; this figure is not the official bill.
- `31 tok/s` — the model's output speed, beside the model in the band and on
  the pane's `速度` row. It appears when a request ends: the provider's reported
  output tokens over the time from the first chunk to the last. Nothing is shown
  while a request streams, as the host and DeepSeek Harness do. A gateway that
  reports no usage falls back to an estimate from the chunks (a CJK character ≈1
  token, anything else ≈4 characters a token). Thinking and tool arguments count
  as output; input and cache tokens do not. It lives in memory only, so a new
  session starts without it.
- the model in use and the reasoning effort level, coloured by level the way
  Claude Code does: `low` yellow, `medium` green, `high` blue, `xhigh` light
  purple, `max` deep purple.
- the branch, with `*` when the working tree has uncommitted changes, beside
  the folder on the second row.
- a `Commit` button in the top-right corner that runs `/commit` (your own
  commit skill; the button reports a toast when no such command exists), and a
  `HUD` button beside it that opens the `/hud` pane.
- `+16 -3` — lines added and removed in the working tree, green and red, as
  Git counts them: tracked files are compared with `HEAD` (including staged
  changes), and non-ignored untracked files are counted as new files. Binary
  files contribute no line counts. It refreshes after every tool call and
  every 2 seconds throughout the session, including during long commands,
  subagent work, and edits from another session. Only changed figures request
  a redraw. A changed line counts as one removed line and one added line.
  Polling resumes after a hot reload without waiting for the next turn.

Diff counters animate for 300 ms when their values change: digits slide up or
down in Desktop, and count towards the new value in the terminal. A new value
replaces an unfinished animation; there is no queue and no extra Git polling.
Zero counts stay visible so undoing all changes can animate too. Opening a view
shows the current values without replaying earlier changes. Desktop respects
the system's reduced-motion preference; other surfaces, or a failed terminal
counter, show plain numbers.

Each finished `Edit` / `Write` row in the transcript also carries that edit's
own `+added -removed`, counted from the tool's structured patch; a `Write` that
creates a file counts the file's content lines. Running, expanded, staged,
errored or interrupted rows, and rows without a usable patch, keep Claude
Code's original rendering.

The second row starts with the active provider's usage under a dim `剩余`
("remaining") heading: every figure after it is what is left, and each `(…)`
beside a figure is when that window resets. MiniMax shows its 5-hour and weekly
windows (`剩余 5小时 78% (30m) · 每周 53% (15h)` — the 5-hour window is 78% full
and resets in 30 minutes; the weekly one 53% with 15 hours left); DeepSeek
shows the account balance instead (`剩余 ¥112.53 (充值 ¥100 / 赠金 ¥12.53)`);
智谱 GLM lists each quota window and appends the plan level, as in `[Pro]`.
The row does not name the provider. It follows the config: switch the profile
that rewrites `settings.json` and the figures switch with it, within one turn
or one 30-second tick. The same row carries the folder, the branch and the
diff, and the quota figures are coloured once they run low.

The `/hud` pane shows the same figures in full, plus the session's turn count,
tool call count, uptime, rate-limit windows, the working tree's diff on its
`diff` row, the last request's wait for its first token on its `TTFT` row, and
the session's agents by status on its `agents` row.

Its `servers` row lists the processes listening on TCP from inside the project
(the Git root, or the session's folder outside a repository): `● node :5173`
while one runs. It is read every 3 seconds while the pane is open, by two
`lsof` calls, and stops when the pane closes or the session ends. A server
that ended leaves the row at the next read; nothing is kept, so a restart
shows as one row and not as a history. A machine without `lsof` shows no row.

The model and effort come from the `turn.step` event, so they are the ones the
actual request used — after any silent downgrade the engine applies for the
model. Before the first turn of a session, and again after any command
settles, they are read in the engine's own order (checked against 2.1.310):
`CLAUDE_CODE_EFFORT_LEVEL` first, since it outranks the settings, then
`modelSettings.<model>.effortLevel` (the engine keys it by the lower-cased
model id, with or without the `[1M]` suffix), then the top-level
`effortLevel`, then `high` — what the engine's own chip reads when nothing
is set and it sends the model's default. So a switch — `/model` above all —
shows up at once instead of at the next turn's first chunk. `max` is
session-only in 2.1.310 and is never saved in settings: the HUD keeps it from
the `/effort` or `/model` confirmation in the session transcript, re-read on
render after the panel closes, until another confirmed level or `auto`
replaces it. Panel commands return only a run reference, without output text.

## Provider usage

The mod reads the merged Claude settings (`$.settings.read()`) and takes
`ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN` from its `env` block — the file
the profile switcher rewrites. Nothing is hard-coded: whichever base URL is in
effect decides which API is asked. `/quota` forces a refresh; otherwise the
answer is reused for 60 seconds and refreshed on a 30-second tick. The pane has
a **刷新用量** button.

| Provider | Detected by | Endpoint | Reports |
| --- | --- | --- | --- |
| MiniMax | `minimax` in the base URL | `api.minimax.cn/v1/token_plan/remains` | 5-hour and weekly windows, percent left, countdown as `1h4m` / `4d12h` |
| DeepSeek | `deepseek` in the base URL | `api.deepseek.com/user/balance` | account balance, split into topped-up and granted |
| 智谱 GLM | `bigmodel` / `zhipu` in the base URL | `open.bigmodel.cn/api/monitor/usage/quota/limit` | each quota's percent left, and the plan level |

The configuration file is the source of truth. Whatever provider it currently
points at is the one that gets queried, and the key comes from that same
configuration — the mod stores no key of its own and keeps none anywhere. A
provider switcher that rewrites `~/.claude/settings.json` therefore switches
what `/quota` reports with no further work.

A base URL the mod does not recognise reads `未适配的供应商（<base URL>）`, or
`settings.json 未设置 ANTHROPIC_BASE_URL` when no base URL is set at all.

## Install

This repository is its own marketplace. Add it, then install the plugin:

```sh
claude plugin marketplace add zeno528/session-hud
claude plugin install topmark@zwf-mods
```

In a session on Claude Code 2.1.275 or later, one command does both:

```
/plugin install topmark --marketplace zeno528/session-hud
```

The repository is private, so a machine that installs it needs access to it.

## Develop

To load a checkout instead, put it in the shell's environment rather than in
`~/.claude/settings.json`, which a provider switcher rewrites:

```sh
# ~/.zshrc
export CLAUDE_CODE_PLUGIN_DIRS="$HOME/mods/session-hud"
```

Start a new shell after that. To try the mod in one session only:

```bash
claude --plugin-dir /Users/zwf/mods/session-hud
```

## Notes

- The branch line is left out when the working directory is not a git
  repository.
- Figures come from the session's own usage report, so they are the same
  numbers the status line shows.
- The quota request is the only network call: once at start, then at most once
  a minute, plus whenever the config changes or you ask. The key never leaves
  the process except in that request.
- The hooks API moves between Claude Code releases; this mod was written
  against 2.1.310.
- The version lives in `.claude-plugin/plugin.json`. Bump it by hand with each
  change and tag that commit `v<version>`. An installed copy only picks up a
  release when this number changes, so bump it before every push.
