# 本地诊断摘要（P1 · 手动白名单导出）

真机问题排查时，需要一份**可人工审阅、可手动分享**的最小诊断摘要。原始
`report.json` 与 overlay 日志里混有路径、英雄/玩家信息、窗口标题、帧与凭据，不能
直接外发；而且它们的结构会随开发漂移。这里把「摘要生成」收成一个纯函数，再套一层
只做本地文件 I/O 的手动 CLI：

- 纯函数：[local-diagnostic.ts](../packages/vision/src/local-diagnostic.ts)
  （零 import、零 I/O、零时钟、零网络、确定性）。
- 测试：[local-diagnostic.test.ts](../packages/vision/src/local-diagnostic.test.ts)
  （全部使用文件内合成数据，不读取 `debug/` 下的真实录制）。
- 手动 CLI：[export-diagnostic.mts](../scripts/export-diagnostic.mts)
  （只在用户显式传 `--report` / `--log` 时读本地文件，只在传 `--out` 时写本地文件）。

## 定位与边界

**做什么**：用户显式运行一次，输入本地 `report.json` 和/或 overlay 日志，输出固定
schema 的 JSON 摘要（stdout 或指定文件），记录计数/耗时分布/日志固定标记计数、
来源状态与截断标记。

**不做什么**：

- 不自动运行、不后台采集、不埋点、不联网、不上传；是否分享由用户决定。
- 不读取截图/帧、LCU 凭据、游戏进程数据，也不读 `debug/` 目录的默认位置，不扫描
  目录、不自动记录新对局。
- 不输出原始日志行、原始 JSON 值、窗口标题、路径、英雄/玩家/装备/对局身份、帧画面
  或 token。
- 不是隐私认证：脱敏是白名单之外的**兜底**，不保证识别所有自由文本里的秘密；分享
  前请自行检查摘要内容。

## 快速用法

```powershell
# 帮助与边界说明（退出码 0）
node --experimental-strip-types scripts/export-diagnostic.mts --help

# 显式给出输入；省略 --out 时只把 JSON 摘要写到 stdout（不落盘）
node --experimental-strip-types scripts/export-diagnostic.mts `
  --report debug/sessions/<dir>/report.json `
  --log <overlay.log>

# 写到一个新文件；--out 不会与 --report / --log 指向同一文件（含符号链接/硬链接）
node --experimental-strip-types scripts/export-diagnostic.mts `
  --report debug/sessions/<dir>/report.json --log <overlay.log> `
  --out diagnostic-summary.json

# 复现实验/审阅时固定时间、版本、阶段与原因码（输出逐字节确定）
node --experimental-strip-types scripts/export-diagnostic.mts `
  --report <report.json> --log <overlay.log> `
  --generated-at 2026-12-18T14:00:00Z --app-version 0.4.1 `
  --phase InProgress --reason-code identity-missing
```

`--report` 与 `--log` 至少显式给一个；只给一个也能导出（另一段标记
`not-provided`）。`--out -` 等价于写 stdout。

### 选项

| 选项 | 含义 |
|---|---|
| `--report <file>` | 会话/诊断 report JSON。只按白名单读取；不是对象 → `sources.report = invalid`。 |
| `--log <file>` | overlay 日志文本。只统计行首固定标签与固定标记，不保留原文。 |
| `--out <file>` | 摘要输出文件；省略或 `-` → 只写 stdout。拒绝与输入同一文件。 |
| `--generated-at <iso>` | 注入 ISO-8601 时间；省略时取本次运行时刻（UTC）。非法值经纯函数降级为 `unknown`。 |
| `--app-version <text>` | 覆盖 `app.version` 标签；省略时读本仓库 `package.json` 的 `version`。 |
| `--phase <name>` | 覆盖/注入 `status.phase`（阶段枚举白名单；其他值 → `unknown`）。 |
| `--reason-code <code>` | 覆盖/注入 `status.reasonCode`（小写稳定原因码；命中敏感模式 → `[redacted]`，形状不符 → `unknown`）。 |
| `--help` / `-h` | 打印含隐私边界的帮助，退出码 0。 |

**退出码**：`0` 成功或打印帮助；`2` 参数/用法错误（无输入、未知选项、位置参数、
重复选项、缺取值、`--out` 与输入同一文件）；`1` 本地读写失败。

**失败时的输出**：

- 错误只写到 stderr，只含参数名与错误码（如 `读取 --report 失败（ENOENT）。`），不
  回显用户传入的路径、选项原文或底层错误消息。
- `--report` 文件不是合法 JSON：stderr 一行警告，报告按 `null` 传给纯函数，摘要里
  `sources.report = "invalid"`，损坏的原文字节不会进入纯函数或输出；退出码仍为 0（摘要
  本身合法）。
- 成功写 `--out` 时 stdout 只有一行字节数确认（不代表上传）；省略 `--out` 时 stdout
  是纯摘要 JSON，可直接管道到 `jq` 等工具。

## 摘要结构（schema v1）

顶层字段固定、顺序固定：

`schema: "hexbox.local-diagnostic"`、`schemaVersion: 1`、`generatedAt`、`app`、
`status`、`counters`、`timings`、`features`、`log`、`sources`、`limits`、
`truncated`、`truncation`。

| 段 | 内容 |
|---|---|
| `generatedAt` | 合法 ISO-8601（含时区）原样保留；缺失/非法 → `"unknown"`。纯函数不读时钟。 |
| `app` | `version`（自由文本，脱敏+长度上限，默认 `unknown`）、`platform`、`arch`（仅白名单枚举）。 |
| `status` | `phase` / `panel` / `capture` / `trigger` 为固定枚举或 `unknown`；`running` 为布尔或 `unknown`；`reasonCode` 为小写原因码、`[redacted]` 或 `unknown`。 |
| `counters` | 仅 11 个固定键：`samples`、`triggerSamples`、`foundFrames`、`droppedStaleFrames`、`openEdges`、`closeEdges`、`openStateFrames`、`recognized`、`labels`、`rerollDetected`、`closeConfirmCancelled`；值为非负安全整数或 `unknown`。 |
| `timings` | 仅 `grabMs` / `detectMs` / `roundMs` / `sincePrevMs`；每项为 `{count, p50Ms, p95Ms, maxMs}`（最近秩百分位，四舍五入到 0.1 ms）或 `unknown`。 |
| `features` | 仅 7 个固定开关：`neuralOcr`、`augmentChain`、`labels`、`recording`、`dataCheck`、`forensics`、`apiTrigger`；布尔或 `unknown`。 |
| `log` | `state` 为 `parsed` / `empty` / `not-provided`；`lines` 为非空行扫描数或 `unknown`；`events` 仅固定标记/标签计数（`parsed` 时含全部 15 个键，含 0）。 |
| `sources` | `report` 为 `parsed` / `empty` / `invalid` / `not-provided`；`log` 为 `parsed` / `empty` / `not-provided`。 |
| `limits` | 实际生效的四个上限（已夹取，见下）。 |
| `truncated` / `truncation` | 是否发生过任一截断，以及 `entries` / `fieldLength` / `outputBytes` / `logLines` / `timingSamples` 细分标记。 |

枚举白名单：`phase`（`None`、`Lobby`、`Matchmaking`、`ReadyCheck`、`GameStart`、
`ChampSelect`、`InProgress`、`Reconnect`、`WaitingForStats`、`PreEndOfGame`、
`EndOfGame`、`TerminatedInError`）、`panel`（`open`/`closed`/`unknown`）、`capture`
（`idle`/`stream`/`unavailable`）、`trigger`（`api`/`pixel`）、`platform`（`win32`、
`darwin`、`linux` 等）、`arch`（`x64`、`arm64` 等 Linux/Unix `process.arch` 值）。

### `report` 白名单映射

只有下列路径会被读取并转成摘要值，其余 `report` 字段（包括英雄/玩家/预设/
`geometry`/`apiLog`/窗口标题/凭据等）**从不读取、从不输出**：

| 摘要字段 | `report` 来源 |
|---|---|
| `status.running` / `capture` / `trigger` / `panel` | `running` / `captureState` / `triggerMode` / `panelState` |
| `counters.samples` | `samples` |
| `counters.triggerSamples` | `trigger.samples` |
| `counters.foundFrames` / `droppedStaleFrames` / `openEdges` / `closeEdges` / `openStateFrames` | `counts` 下同名键 |
| `counters.recognized` | `recognized.length`（仅数组长度） |
| `counters.labels` | `labels.length`（仅数组长度） |
| `counters.rerollDetected` | `reroll.detected` |
| `counters.closeConfirmCancelled` | `closeConfirm.cancelled` |
| `timings.*` | `timings.grabMs` / `detectMs` / `roundMs` / `sincePrevMs`（数字或数字数组；过滤负数/非有限/超范围） |

`LocalDiagnosticInput` 上同名的显式字段优先于 `report`；显式 `null` 表示“明确未知”，
会覆盖 `report` 推导值（`undefined`/缺省表示未提供）。显式对象里的非白名单键一律忽略。

### 日志统计

只统计每行行首的小写 `[tag]` 与行内固定标记字符串，不把日志行写进摘要：

- 标记计数：`panelOpened`（▶ 面板出现）、`panelClosed`（◀ 面板消失）、
  `heroUnresolved`（未能确定本局英雄）、`tierMissing`（查不到强度）、`captureOn`
  （开截屏：）、`captureOff`（关截屏：）、`warnings`（⚠）、`errors`（❌/⛔）。
- 行首标签计数：`tagAugment`、`tagHexbox`、`tagVision`、`tagOcr`、
  `tagOverlayCanvas`、`tagWorker`；其余标签或无标签的非空行归入 `tagOther`。
  各 `tag*` 计数之和等于 `log.lines`。
- 空行/纯空白行不计入 `lines`；全空日志 → `state: "empty"`、`lines: 0`、`events: {}`。

## 脱敏设计

报告的原始值只有在通过数字/枚举/长度校验后才可能成为计数或枚举；**日志原文与
`report` 原始值不会出现在输出**。自由文本字段只有两个：`app.version` 与
`status.reasonCode`，它们是脱敏兜底的对象：

1. 控制字符/换行 → 空格，连续空白折叠，首尾修剪。
2. URL → `[redacted-url]`。
3. `Bearer …` / `Basic …` → 保留前缀 + `[redacted]`。
4. key/value 与 JSON 赋值（键后缀 `token`/`key`/`secret`/`password`/`cookie`/
   `authorization`/`credential` 等，含 `HEXBOX_*_TOKEN` 这类前缀键）→ 保留键名与
   分隔符，值换成 `[redacted]`。
5. `sk-…`、`rk-…`、`pk-…`、`ghp_/gho_/ghu_/ghs_/ghr_/github_pat_`、`xox*`、
   `AKIA…`、JWT `eyJ…` → `[redacted]`。
6. 绝对路径（Windows 盘符、UNC、`%LOCALAPPDATA%`、`$HOME`/`~`、`/home/...` 等）→
   `[redacted-path]`。
7. 长不透明串 → `[redacted]`：≥24 位 hex；≥24 位字母数字/下划线/连字符/加号/等号
   连续串且同时含字母与数字，或大小写混合（避免误吞全小写普通长词）。
8. 长度上限按 Unicode 码点截断（不劈开代理对），保留前缀 + `…[truncated]`，并置
   `truncation.fieldLength = true`。

`reasonCode` 额外要求形如 `identity-missing`（小写字母开头、段间 `._-` 分隔、
总长 ≤128）；命中敏感模式 → `[redacted]`，形状不符 → `unknown`。

**注意**：脱敏是启发式兜底而非秘密保险箱。不要把凭据/路径塞进 `--app-version` 或
`--reason-code` 期望它一定被识别；`report`/日志的其余数据本身就不会被读取。

## 上限与截断行为

| 参数 | 默认 | 允许范围（越界夹取） | 行为 |
|---|---|---|---|
| `maxOutputBytes` | 4096 | 1024–65536 | 输出 UTF-8 总字节上限（含尾随换行）；低于 1024 夹到 1024。非法/缺省 → 默认。 |
| `maxEntries` | 32 | 1–256 | `counters` + `timings` + `features` + `log.events` 动态键总数上限。 |
| `maxStringLength` | 80 | 40–256 | `version` / `reasonCode` 的码点上限。 |
| `maxLogLines` | 20000 | 1–500000 | 最多扫描的日志非空行数，之后的行不统计。 |
| 每键耗时样本 | 10000 | 固定常量 `MAX_TIMING_SAMPLES` | 超出后只统计前 10000 个合法样本并置 `timingSamples`。 |

裁剪顺序固定、可复现：

1. **条目上限**：按 `counters` → `timings` → `features` → `log.events` 的顺序保留
   前 `maxEntries` 个键（各段内部按白名单顺序）；丢弃的键让
   `truncation.entries = true`。
2. **字节上限**：`formatLocalDiagnostic` 先尝试两空格缩进版；超过 `maxOutputBytes`
   时回退为紧凑单行 JSON（仍带尾随换行、不丢字段、不置截断标记）。`buildLocalDiagnostic`
   若发现连紧凑版也超过预算，置 `truncation.outputBytes = true`，再按
   `log.events` → `features` → `timings` → `counters` 的逆序继续逐键丢弃（同时置
   `entries`）；仍不够则把 `version` / `reasonCode` 压成 `[truncated]`
   （同时置 `fieldLength`）；极端情况下回退到固定骨架，保证落在预算内。
3. `truncated = entries || fieldLength || outputBytes || logLines || timingSamples`。

`formatLocalDiagnostic(summary)` 本身确定性：同一摘要对象与 `limits` 总是得到相同
文本；两种格式都是合法 JSON（按 UTF-8 字节计），可被重新解析。优先缩进是为了人工
阅读；低预算下自动退紧凑格式。

## 缺失、损坏与确定性

- `report` 缺失 → `sources.report = "not-provided"`、`counters`/`timings` 为空；
  空对象 `{}` → `"empty"`；数组/标量/字符串/`null` → `"invalid"`。
- 字段类型不对、非白名单值、非法数字（负、非安全整数、非有限）→ 对应字段
  `unknown`/省略；嵌套文本不会泄漏到错误信息或摘要。只读取对象自有属性，原型/继承
  键（如 `__proto__` 污染）不生效。
- CLI 遇到不合法 JSON 报告 → 传 `null` → `sources.report = "invalid"` 并 stderr 警告。
- 纯函数不读时钟：`generatedAt` 只来自显式输入；CLI 省略 `--generated-at` 时才取运行
  时刻。输入对象键序不影响输出；同输入同上限输出逐字节一致。
- `logText` 可传字符串或字符串数组；`\n` / `\r\n` / `\r` 都按行切分（数组等价于用
  `\n` 连接）。

## 验证方法

```powershell
# 纯函数单测（25 条，合成数据；不读 debug/，不联网）
node --experimental-strip-types --test-isolation=none --test `
  packages/vision/src/local-diagnostic.test.ts --test-timeout=30000

# 类型检查（vision 包 + scripts）
node node_modules/typescript/bin/tsc --noEmit -p packages/vision/tsconfig.json
node node_modules/typescript/bin/tsc --noEmit -p scripts/tsconfig.json

# 手动 CLI 冒烟
node --experimental-strip-types scripts/export-diagnostic.mts --help
```

测试覆盖：空输入/结构/确定性、注入时间合法性、枚举白名单、report 白名单抽取与私有
字段不泄漏、显式覆盖/`null`/功能开关归一、路径/URL/Bearer/token/sk-/ghp_/JWT 脱敏、
原因码校验、每字段长度与代理对安全、耗时统计与样本上限、日志标记/标签统计与行数上限、
空/损坏/缺字段、原型污染、条目/参数/字节上限与截断标记、摘要可再解析。

## 残余风险与已知限制

- **自由文本脱敏是启发式**：新的凭据格式或未列出的路径形态可能漏识别；不要把秘密
  放进 `version` / `reasonCode` 或 `--app-version` / `--reason-code`。
- **日志标记/标签依赖代码字符串**：若 overlay 日志文案或标签名改动，相应计数会
  下降或归入 `tagOther`，需要同步更新白名单；这是有意的白名单行为。
- **`--max` 不暴露在 CLI**：CLI 固定使用模块默认上限（4096 字节 / 32 条目 / 80 码点 /
  20000 行）；纯函数/测试可传自定义 `limits`。
- **损坏 JSON 不尝试 salvage**：解析失败整体记 `invalid`；请修复或重新生成源文件后再
  导出（原始报告仍在本机）。
- **`--out` 写入不是原子替换**：`writeFileSync` 直接写目标文件；写到一半失败可能留下
  不完整文件（stdout 模式无此问题）。已阻止覆盖输入文件（路径、符号链接与硬链接），
  但不阻止覆盖你指定的其他已有文件。
- **上限夹取不是安全边界**：允许的最小预算为 1024 字节；极长输入文件仍会被完整读入
  内存后再按行/字段裁剪（日志扫描为线性，最多处理 20000 个非空行后停止计数，但读取
  文件本身无流式上限）。
- **平台枚举**只收录常见 Node `process.platform`/`process.arch` 值；非白名单平台/架构
  会显示 `unknown`。
- **摘要不是完整诊断**：耗时只有 p50/p95/max（无原始样本）、日志只有计数（无原文），
  无法替代人工查看原始本地文件；分享前请人工确认。
