# topmark

[English](README.md) | 中文

Claude Code 的 mod。它在输入框上方绘制两行 HUD，并提供 `/hud` 面板，让你
不用离开终端就能看到剩余上下文、当前模型和所在分支。`/quota` 命令查询供应商
自己的用量 API。

## 显示内容

输入框上方两行，顶部一条暗色细线：

```
──────────────────────────────────────
ctx 42% 84k/200k   MiniMax-M3.1-Flash · max   31 tok/s
剩余 5小时 78% (30m) · 每周 53% (15h)   📁 ~/project   feature/x* +16 -3
```

- `ctx` —— 上下文窗口占用率，低于 60% 绿色，60%–85% 黄色，85% 以上红色。
  引擎在两次上报之间不给数字，此时保留上一次的值，而不是闪成 0。
- `预估 ¥0.02` —— 当前会话 DeepSeek 模型的 token 费用，仅在显示时取整。
  每个新会话从零开始；恢复（resume）的会话会读回已记录的总计。其他供应商
  不显示费用。搜索 / 抓取（Search/Fetch）的费用不计入，供应商行会单独显示
  账户余额。
- 估算采用 DeepSeek 公布的 Flash 与 Pro 价格、北京高峰时段以及 2026–2027 年
  法定节假日。超出该日期范围、跨高峰边界的调用、缺少用量数据，以及首次
  出现时已经进行过工作的会话，都会让估算不完整（不再单独打标）。官方规则
  变化时价格和节假日需要更新；该数字不是官方账单。
- `31 tok/s` —— 模型输出速度，显示在模型旁边，面板里是 `速度` 行。请求
  结束后用供应商上报的 output tokens 计算，按首个 chunk 到最后一个 chunk 的
  时间；生成过程中不显示，与宿主和 DeepSeek Harness 一致。不上报 usage 的
  网关改用 chunk 估算（中文 ≈1 tok/字，其余 ≈4 字符/tok）。思考与工具参数
  计入输出，输入与缓存 token 不计。它只存在内存里，新会话从空开始。
- 当前模型和推理强度等级，按 Claude Code 的方式着色：`low` 黄色、`medium`
  绿色、`high` 蓝色、`xhigh` 浅紫色、`max` 深紫色。
- 当前分支，工作区有未提交改动时带 `*`，与目录同在第二行。
- 右上角一个 `Commit` 按钮，点击即运行 `/commit`（你自己的提交 skill；没有
  这个命令时按钮会弹提示），旁边还有一个 `HUD` 按钮，点击打开 `/hud` 面板。
- `+16 -3` —— 工作区新增和删除的行数，绿色和红色，按 Git 的算法：已跟踪
  文件与 `HEAD` 比较（包含已暂存改动），未被忽略的未跟踪文件按新文件计。
  二进制文件不计行数。每次工具调用后以及整个会话期间每 2 秒刷新一次，包括
  长命令、subagent 工作和另一会话中的编辑期间。只有数值变化时才请求重绘。
  修改一行计为删除一行加新增一行。热重载后无需等到下一轮即可恢复轮询。

差值计数器在数值变化时播放 300 毫秒动画：Desktop 中数字向上或向下滑动，
终端中逐步计数到新值。新的数值会替换未完成的动画；没有队列，也不额外轮询
Git。零值保持可见，因此撤销所有改动也能触发动画。打开视图时显示当前值，
不重放之前的变动。Desktop 遵循系统的"减少动态效果"偏好；其他界面，或终端
计数器失败时，显示普通数字。

transcript 中每个已完成的 `Edit` / `Write` 行也会在行内显示该次编辑自己的
`+added -removed`，数据来自工具的结构化 patch；新建文件的 `Write` 按文件
内容行数计算。运行中、已展开、已暂存、出错或中断的行，以及没有可用 patch
的行，保留 Claude Code 的原始渲染。

第二行以暗色的 `剩余` 开头，是当前供应商自己的用量：这个词后面的每个数字都
是"还剩多少"，数字旁的 `(…)` 是该窗口的重置倒计时。MiniMax 显示 5 小时和每周
两个窗口（`剩余 5小时 78% (30m) · 每周 53% (15h)` —— 5 小时窗口还剩 78%，30
分钟后重置；每周窗口还剩 53%，15 小时后重置）；DeepSeek 显示账户余额
（`剩余 ¥112.53 (充值 ¥100 / 赠金 ¥12.53)`）；智谱 GLM 列出各配额窗口，并在
末尾带套餐等级（如 `[Pro]`）。行内不显示供应商名，它跟随配置：切换重写
`settings.json` 的 profile，数字会在一个 turn 或一个 30 秒 tick 内随之切换。
同一行还有目录、分支和差值；用量偏低时数字变色。

`/hud` 面板完整显示同样的数字，另外还有会话的 turn 数、工具调用次数、
运行时长、速率限制窗口、工作区差值（`diff` 行）、上一次请求等待首个
token 的时间（`TTFT` 行），以及按状态统计的 agent（`agents` 行）。

面板还有 `servers` 行：项目根目录（Git 仓库根，非仓库时取会话目录）下
正在监听 TCP 的进程，`● node :5173` 表示在跑。只在面板打开时每 3 秒读
一次（两次 `lsof`），面板关闭或会话结束即停。进程结束后下一次读取就从
这一行消失，不留历史记录，所以重启同一个服务只显示一行。没装 `lsof` 的
机器不显示这一行。

模型和推理强度来自 `turn.step` 事件，因此是实际请求所用的值——包括引擎为
模型静默降级之后的值。会话第一轮之前，以及任何命令结束之后，它们按引擎
自己的优先级读取（已对照 2.1.310 验证）：先 `CLAUDE_CODE_EFFORT_LEVEL`，
因为它优先于设置；再 `modelSettings.<model>.effortLevel`（引擎用小写的
模型 ID 作键，带不带 `[1M]` 后缀都认）；再顶层 `effortLevel`；最后是
`high` —— 什么都没设时引擎自己的模型标签显示的就是它（请求里发的是模型
默认值）。切换（尤其是 `/model`）会立即生效，而不是等到下一轮的第一个
chunk。`max` 在
2.1.310 中仅限当前会话，从不写入设置：
HUD 从会话 transcript 里 `/effort` 或 `/model` 的确认信息中保留它，面板关闭
后的每次渲染重新读取，直到另一个确认的等级或 `auto` 取代它。面板命令只返回
运行引用，不返回输出文本。

## 供应商用量

mod 读取合并后的 Claude 设置（`$.settings.read()`），从 `env` 块中取
`ANTHROPIC_BASE_URL` 和 `ANTHROPIC_AUTH_TOKEN`——也就是 profile 切换器
重写的那个文件。没有任何硬编码：当前生效的 base URL 决定查询哪个 API。
`/quota` 强制刷新；否则结果复用 60 秒，并由 30 秒 tick 刷新。面板里有
**刷新用量** 按钮。

| 供应商 | 识别方式 | 端点 | 报告内容 |
| --- | --- | --- | --- |
| MiniMax | base URL 含 `minimax` | `api.minimax.cn/v1/token_plan/remains` | 5 小时和每周窗口、剩余百分比、倒计时 `1h4m` / `4d12h` |
| DeepSeek | base URL 含 `deepseek` | `api.deepseek.com/user/balance` | 账户余额，分为充值余额和赠送余额 |
| 智谱 GLM | base URL 含 `bigmodel` / `zhipu` | `open.bigmodel.cn/api/monitor/usage/quota/limit` | 各限额剩余百分比，以及套餐等级 |

配置文件是唯一事实来源。它当前指向哪个供应商就查询哪个，密钥也来自同一份
配置——mod 不保存自己的密钥，任何地方都不存。因此，重写
`~/.claude/settings.json` 的供应商切换器无需其他操作就能切换 `/quota` 的
报告内容。

无法识别的 base URL 显示 `未适配的供应商（<base URL>）`；完全没有设置
base URL 时显示 `settings.json 未设置 ANTHROPIC_BASE_URL`。

## 安装

本仓库自身就是一个 marketplace。先添加，再安装：

```sh
claude plugin marketplace add zeno528/session-hud
claude plugin install topmark@zwf-mods
```

在 Claude Code 2.1.275 及以上的会话里，一条命令即可：

```
/plugin install topmark --marketplace zeno528/session-hud
```

仓库是私有的，安装的机器需要有访问权限。

## 本地开发

要直接加载本地检出，把它放进 shell 环境，而不是
`~/.claude/settings.json`（后者会被供应商切换器重写）：

```sh
# ~/.zshrc
export CLAUDE_CODE_PLUGIN_DIRS="$HOME/mods/session-hud"
```

之后新开一个 shell。只在单次会话中试用：

```bash
claude --plugin-dir /Users/zwf/mods/session-hud
```

## 说明

- 工作目录不是 git 仓库时，不显示分支行。
- 数字来自会话自己的用量报告，与状态栏显示的是同一组数字。
- 配额请求是唯一的网络调用：启动时一次，之后每分钟最多一次，外加配置变化
  或手动请求时。除该请求外，密钥不会离开进程。
- hooks API 在 Claude Code 各版本之间会变动；本 mod 针对 2.1.310 编写。
- 版本号在 `.claude-plugin/plugin.json` 里。每次改动手动递增，并给该提交打
  `v<版本号>` tag。已安装的副本只在这个号变化时才会更新，所以每次推送前都要递增。
