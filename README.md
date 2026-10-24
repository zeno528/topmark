# session-hud

A mod for Claude Code. It draws a one-line heads-up display above the prompt
and a `/hud` pane, so you can see how much context you have left, what the
session has cost, which model is in use and which branch you are on without
leaving the terminal. A `/quota` command queries the provider's own usage API.

## What it shows

Above the prompt, two rows behind a left accent bar:

```
▎ctx 42%   84k/200k   $0.31   MiniMax-M3.1-Flash · max   feature/x*   +16 -3
▎DeepSeek 余额 ¥5.57 (充值 ¥5.57 / 赠金 ¥0.00)
```

- `ctx` — the context window's fill, green under 60%, yellow to 85%, red above.
- `$` — what the session has cost so far.
- the model in use and the reasoning effort level, coloured by level the way
  Claude Code does: `low` yellow, `medium` green, `high` blue, `xhigh` light
  purple, `max` deep purple.
- the branch, with `*` when the working tree has uncommitted changes.
- `+16 -3` — lines added and removed in the working tree, green and red, as
  `git diff --numstat` counts them. It refreshes when a turn ends.
- `↻ +5 -2` — the same counts for the current round alone: one round is one
  user request through the answer that ends it, and the figures start over the
  moment the next round begins. A subagent's work counts into the round around
  it.

The second row is the active provider's own usage, coloured when it runs low.
It follows the config: switch the profile that rewrites `settings.json` and the
row switches with it, within one turn or one 30-second tick.

The `/hud` pane shows the same figures in full, plus the session's turn count,
tool call count, uptime, rate-limit windows, and the round's own diff on its
`turn` row beside the working tree's on `diff`.

The model and effort come from the `turn.step` event, so they are the ones the
actual request used — after any silent downgrade the engine applies for the
model. Before the first turn of a session, and again after any command
settles, they come from the session's own model and the effort the settings
hold for it: effort is keyed per model (`modelSettings.<model>.effortLevel` in
the merged settings), with `CLAUDE_CODE_EFFORT_LEVEL` as the session-wide
fallback. A switch — `/model` above all — therefore shows up at once instead
of at the next turn's first chunk.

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

A base URL the mod does not recognise reads `当前供应商未适配`.

## Setup

The mod is loaded from a directory of its own. Put it in the shell's
environment rather than in `~/.claude/settings.json`, which a provider
switcher rewrites:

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
  against 2.1.309.
