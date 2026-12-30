# Whale Pod 插件 v2 隔离原型报告

范围：只写入 `C:\MAVE\port\whale-pod-v2\plugin\`。未修改 live profile 的 `C:\Users\Administrator\.dsh\profiles\desktop\node_modules\@tigaly\dsh-whale-pod`，未改 `cordis.patch.yml`，未重启 DSH，未执行 git commit。

复制方式：live 插件完整复制到 `plugin/`；`plugin/node_modules` 是指向 live 插件 `node_modules` 的 Windows Junction（其中只有 `zod`，约 7.4MB），用于离线 Node 测试，未复制大依赖。安装到 live 时不要复制这个 Junction，保留 live 目录原有 `node_modules` 即可。

## 改动文件

修改（相对 live，diff 行数）：

| 文件 | 变更 |
|---|---|
| `index.js` | Config schema 增加 `presets_file`；`user/message` 时调用 `rt.noteUserMessage`；help 文案增加触发词说明与 `swarm_mode` 说明 |
| `src/auto.js` | 触发词常量/匹配/剥离；自动开局仅在命中触发词且 mode 开启时发生；`startConfigured` 的 `canStart` 改为检查 `mode.enabled(agent.session)` |
| `src/tools.js` | `coordinatorPolicy` 移出；`agy-swarm:role` 改用稳定 `sectionText`；`register` 支持无 active board 的协调者主动开板与 `direct` 直通；`swarm_assign` 支持 `preset` 与自动开板；新增 `swarm_open`、`swarm_presets`、`swarm_mode`；`swarm_board` 输出 roundNote |
| `src/runtime.js` | +85 -19：`noteUserMessage`/`latestUserMessage`；失败/中断/无报告通知与上限；`pause` 支持自定义 notice；`monitor` 缺失报告兜底；`drain` 失败挂点；清理定时器 |
| `src/config.js` | +5 -1：`normalizeConfig` 保留/校验 `presets_file` |
| `src/options.js` | +10 -2：`configurationOptions` 优先从外部 presets 生成 `taskTypes`/`roles`，缺失时回退内置 |

新增：

| 文件 | 行数 | 作用 |
|---|---|---|
| `src/policy.js` | 2 | 从 `tools.js` 原样迁出的 `coordinatorPolicy` 常量（`export const`） |
| `src/prompt.js` | 44 | 稳定系统提示词：`COORDINATOR_TEXT`、`roleText`、`sectionText`；role 文案只依赖固定事实 |
| `src/failure.js` | 55 | 失败/中断/缺报告 notice 文案与 `partialArtifacts`、`hasCurrentReport`、`FAILURE_RETRY_LIMIT=3` |
| `src/presets.js` | 166 | 外部 presets JSON 解析/缓存/查询/注入/摘要/转设置页选项 |
| `tests/v2-check.mjs` | 约 530 | 24 项离线行为测试（Node，使用 stub 替代宿主模块） |
| `tests/stubs/dsh-tools.mjs`、`tests/stubs/dsh-llm.mjs` | 各几行 | 离线测试用宿主模块 stub |
| `tests/fixtures/presets.fixture.json` | - | 预设注入测试 fixture（不依赖 presets 目录） |
| `check.py` | 约 140 | 验收脚本：文件/语法检查 + 运行 v2-check + mode 接线检查，输出 `PLUGIN_V2_OK` |

## 1) 触发词开板（`src/auto.js`）

- `TRIGGER_WORDS = ['鲸群出动','出动鲸群','派sub','派个sub']`，正则 `/鲸群出动|出动鲸群|派\s*个?\s*sub/gi`（`sub` 不区分大小写，允许「派 个 sub」）。
- `matchTrigger` / `hasTrigger` / `stripTriggerWords`：剥掉所有触发词及前导分隔标点（`：，、:` 等）并压缩空白。
- `SwarmAutoStart.maybeStart`：`/swarm` 前缀直接返回（手动命令路径不变）；未命中触发词直接返回——普通消息即使 mode 开启也不会自动开板；命中触发词后**再检查 `this.mode?.enabled(agent.session) === true`**，mode 关闭时直接返回、不开板也不激活 worker；mode 开启时以剥离后的文本作为 objective（只发触发词时回退原消息），`startConfigured` 的 `canStart` 为 `() => this.mode?.enabled(agent.session) === true`（预检后再确认一次）。
- 保留 `looksLikeConfirmation`、`boardIsLive` 停摆让位逻辑与 `LIMITS.objective` 限制。

## 2) 协调者主动开板（`src/tools.js` + `src/runtime.js`）

- `register` 的 `targetFor`：有 active board 时沿用原 `rt.require` 的 state/role 校验；无 active board（或旧 board 已 stopped/complete）且 `canProactivelyOpen(agent)` 为真时返回 `{ root: agent, board: null, needsOpen: true }`。`canProactivelyOpen` 要求：root 会话（非 subagent、`subagents.rootOf(agent)===agent`）、且 `mode` 缺省或 `mode.enabled(session)===true`（与工具可见性 `firstStep` 的 mode 门控一致）。
- `swarm_assign`（`{ canOpen: true }`）：在路由预检、默认路由解析通过后，若 `board` 为空则调用 `rt.open(root, objective)` 开板；objective 取「最近用户消息（`rt.latestUserMessage`，由 `index.js` 在 `user/message` 时记录）→ `args.title` → 第一个 worker 的 brief → `'Whale Pod'`」，并截断到 `LIMITS.objective`；`plan()` 的 `args.title` 会把 board title 设为传入 title；新开板时把协调者 cursor 设为 goal 帖号；随后 `rt.publish` 正常派工。已存在 active board 时行为与原逻辑一致（不换板）。
- 新增 `swarm_open` 工具（`{ canOpen: true }`）：协调者可直接 `title`/`objective` 开板（无触发词）；已 active 时返回提示不重复开板。
- 新增 `swarm_presets` 工具（`{ noBoard: true }`）：无 active board 也可查询当前预设列表。
- `firstStep` 增加 `swarm_open`、`swarm_presets`，仍只在 mode enabled 时对 root 可见；`swarm_mode` 例外，见下节。

## 2.1) `swarm_mode` 会话开关工具（`src/tools.js`）

- 工具名 `swarm_mode`，仅 root lead 可用（`isRootLead`：非 subagent 且 `subagents.rootOf(agent) === agent`）。可见性在 `available` 中单独放行：无 active board 时 `if (name === 'swarm_mode') return isRootLead(agent)`，**不检查 `mode.enabled`**，因此 mode 关闭时 root lead 仍能看到并调用；有 active board 时沿用角色校验（`lead = ['coordinator']`），worker/verifier/auditor 看不到。execute 内再次校验 `isRootLead`，worker/subagent 直接调用会抛 `This action is unavailable to this swarm member.`。
- 参数：`enabled`（可选 boolean）、`status`（可选 boolean）。无参数或只传 `status:true` 返回 `Whale Pod mode is ON/OFF for this session.`；传 `{enabled:true}` / `{enabled:false}` 调用已有 `mode.save(root.session, args.enabled)`，随后 `await ctx.sessions.flush(root.session)`（缺失时忽略），再读取 `mode.enabled(root.session)` 返回 `Whale Pod mode is now ON for this session. Staff the round with swarm_assign or swarm_open.` 或 `Whale Pod mode is now OFF for this session. Trigger words will no longer auto-open a board.`。
- `register` 增加 `{ direct: true }` 选项：跳过 `targetFor` 的 board/角色解析与 auto 等待，直接把 `{ root: exec.agent }` 传给执行函数，因此 mode 关闭、无 board 时也能调用。
- 工具描述写明：用户明确说了触发词（鲸群出动/出动鲸群/派sub/派个sub）但鲸群 mode 关闭时，协调者可调用 `swarm_mode {enabled:true}` 打开开关，然后立刻用 `swarm_assign` / `swarm_open` 派工，不需要点 UI 或走 CUA。
- `src/prompt.js` 的 `COORDINATOR_SUFFIX` 同步加了一句「mode 关闭时若用户说触发词，先 `swarm_mode {enabled:true}` 再 `swarm_assign`/`swarm_open`」，仍为稳定常量（不随轮次变化）。

## 2.2) mode 总开关语义（统一后）

- mode 开启：触发词自动开板（剥离触发词）、协调者主动 `swarm_assign`/`swarm_open` 开板、`/swarm <任务>` 手动命令均可用。
- mode 关闭：触发词**不**自动开板（`auto.maybeStart` 提前返回）；`swarm_assign`/`swarm_open` 仍被 `canProactivelyOpen`/`firstStep` 门控；`/swarm` 命令路径不变；root lead 仍可见可用 `swarm_mode`，可自行开启后再派工。

## 3) 稳定系统提示词（`src/prompt.js` + `src/policy.js` + `src/tools.js`）

- `agy-swarm:role` 的 `text` 现在只调用 `sectionText({ agent, found: rt.locate(agent), mode, available })`。
- 协调者（含 idle 且 mode enabled、active、board 已收尾）一律返回同一常量 `COORDINATOR_TEXT = coordinatorPolicy + COORDINATOR_SUFFIX`；不再拼接 `rt.roundNote()`、不随 roster 变化、不随 active/idle 切换。
- 动态轮次信息保留在 `swarm_board` 工具输出：协调者调用时在 `boardText` 前加 `Round note: <rt.roundNote(root)>`（含原 roundNotes 与 roster 句），不进入 system prompt。
- worker/verifier/auditor 的 `roleText(member)` 只依赖固定事实（`name`、`role`、`isolated` 标志）；移除了 `killed → ''`、`!checkout` 动态片段、board phase 判断，checkout 变化/收尾后文案不变。
- 普通未开启 mode 且从未有 board 的根会话仍返回 `''`，不影响无关会话。

## 4) 失败反馈（`src/failure.js` + `src/runtime.js`）

挂点与行为：

- `runtime.onEnd`（子会话/协调者运行结束）：
  - `stopReason === 'completed'` 且成员是 worker/auditor 且 `!hasCurrentReport(member)`（`report >= briefNo`）→ `scheduleNoReportCheck`（`noReportGraceMs` 默认 5s）→ `checkNoReport` 发 `missingReportNotice` 到 board（`to: ['coordinator']`）并 `later(deliver)` 唤醒协调者；同一 `boardId:memberId:briefNo` 只提醒一次；协调者 `revise`/重新报告后按新 briefNo 重新判断。
  - `HOST_INTERRUPTED`（`aborted/cancelled/canceled/interrupted/timeout`）：每次尝试都发 `interruptNotice`（`@name interrupted by the Host (<stopReason>); attempt n/3; error: …; partial artifacts: …`）到协调者，并保留原 re-arm 帖；超过 `HOST_INTERRUPT_RETRIES=3` 后 `pause` 并发终态 `failureNotice`（`failed after 3/3 attempts at run: host-cancelled …`）。原实现上限 10 且只在第 1 次/放弃时提示，现为 3 且逐次提示。
  - 其他非完成 stopReason（error/max-tokens/blocked 等）：`pause` 并发 `failureNotice`（阶段 `run`、错误文本、`partial artifacts`）到协调者。
- `runtime.drain` catch：激活/投递失败时 `pause` 并带 `failureNotice`（阶段 `activation` / `delivery`），不再只有笼统的 paused 文案。
- `runtime.pause`：新增 `options.notice`，默认行为不变；对子成员仍 `later(deliver)` 唤醒协调者。
- `runtime.monitor`：兜底提醒文本追加 `Missing reports: @name (brief #N)…`。
- `partialArtifacts`：有 `checkout` 记录 `worktree <path> (branch …, base …)`；有 `cwd` 记录 `cwd … (no worktree checkout recorded)`；否则 `none recorded (no worktree checkout or cwd on the board)`。
- 唤醒方式：notice 帖 `to: ['coordinator']`，`pause`/`checkNoReport` 后 `deliver` 会通过 `root.steer` 把 outbox 帖投给协调者（测试验证了 `steered` 内容）。
- 清理：`close`/`dispose` 清理无报告定时器与去重集合。

限制：

- 重试计数 `interrupts` 在内存中；DSH 重启后 `resumeAfterRestart` 通过 board 上 `@name interrupted by the Host` 的 notice 数恢复上限（上限同样为 3）。
- 阶段粒度来自插件可见的 hook：`run`（onEnd）、`delivery`/`activation`（drain catch）、`report-missing`（无报告）；拿不到更细的 LLM/工具级失败阶段。
- 无报告检测是启发式（`report >= briefNo`），宽限期 5s，成员结束回合后若立即被人工恢复/新 brief 可能不触发或延后触发；monitor 仍按 `quietMs` 做最终兜底。
- 每次中断都通知协调者会增加唤醒与上下文成本；这是「不静默重试」的代价。

## 5) 预设支持（`src/presets.js` + `src/options.js` + `src/config.js` + `index.js` + `src/tools.js`）

- 路径解析顺序：配置 `presets_file` → 环境变量 `WHALE_POD_PRESETS_FILE` → 插件同级 `../../presets/presets.json`（即 `C:\MAVE\port\whale-pod-v2\presets\presets.json`）→ 绝对默认 `C:\MAVE\port\whale-pod-v2\presets\presets.json`。`readPresets` 不抛异常，返回 `{ path, exists, presets, error }`，按 mtime/size 缓存。
- `swarm_assign` worker schema 新增 `preset`；`prepareWorkersWithPresets` 在派活前：未知 preset 直接报错并列出可用 id；按 `defaultModel` 补 `route`（仅当 worker 未显式给 route）；把 `duties`/`boundaries`/`deliverables`/`notes` 以 `[Preset: id · name]` 块注入 brief 前部（幂等，重复调用不重复注入）；缺 `displayName` 时用角色名（截断 24 字符）。注入后的 route 仍走原有 `validateRoute`/`assertRouteAuthorized` 校验，未授权模型仍按原错误拒绝。
- 新增 `swarm_presets` 工具输出预设摘要（id、名称、默认模型、duties/boundaries 数、taskTypes）。
- `configurationOptions(config)`：有可用预设时把 presets 的 `taskTypes`/`roles` 转成设置页兼容结构（`label/description/brief` 仍是 `{zh,en}`，并附带 `defaultModel/taskTypes/duties/boundaries/deliverables/notes/optional`），另返回 `presetsSource`/`presetsError`；无预设文件时回退内置 `TASK_TYPES`/`ROLES`。`TASK_TYPES`/`ROLES` 导出本身保持原样以兼容旧代码。
- 配置：`config.js` `normalizeConfig` 保留 `presets_file`（字符串，≤512），`index.js` Config schema 增加 `presets_file`。live profile 的 `cordis.patch.yml` 未改；安装后可通过配置或 `WHALE_POD_PRESETS_FILE` 指定预设文件（默认绝对路径也会生效，只要该文件存在）。

## 6) 自测

命令：

```powershell
python C:\MAVE\port\whale-pod-v2\plugin\check.py
```

真实输出（摘录完整 PASS 行，退出码 0）：

```text
PASS file exists: index.js
PASS file exists: src/auto.js
PASS file exists: src/prompt.js
PASS file exists: src/policy.js
PASS file exists: src/presets.js
PASS file exists: src/failure.js
PASS file exists: src/tools.js
PASS file exists: src/runtime.js
PASS file exists: src/options.js
PASS file exists: src/config.js
PASS file exists: src/board.js
PASS file exists: tests/v2-check.mjs
PASS file exists: tests/fixtures/presets.fixture.json
PASS file exists: tests/stubs/dsh-tools.mjs
PASS file exists: tests/stubs/dsh-llm.mjs
PASS trigger word present in src/auto.js: 鲸群出动
PASS trigger word present in src/auto.js: 出动鲸群
PASS trigger word present in src/auto.js: 派sub
PASS trigger word present in src/auto.js: 派个sub
PASS external presets.json readable: C:\MAVE\port\whale-pod-v2\presets\presets.json (14 roles)
PASS node --check: index.js
PASS node --check: src/auto.js
PASS node --check: src/prompt.js
PASS node --check: src/policy.js
PASS node --check: src/presets.js
PASS node --check: src/failure.js
PASS node --check: src/tools.js
PASS node --check: src/runtime.js
PASS node --check: src/options.js
PASS node --check: src/config.js
PASS node --check: src/board.js
PASS node --check: src/remote.js
PASS node --check: src/scheduler.js
PASS node --check: src/delivery.js
----- tests/v2-check.mjs output -----
PASS trigger: hit/miss
PASS trigger: strip from objective
PASS trigger: ordinary message never opens a board (even with mode on)
PASS trigger: /swarm manual path is not consumed by auto start
PASS trigger: message with trigger opens board when mode is on and strips objective/title
PASS trigger: bare trigger still opens a board
PASS mode: trigger words do not auto-open a board when mode is off
PASS mode: swarm_mode queries and toggles the session switch via mode.save
PASS mode: swarm_mode visible to root lead when mode off, unavailable to workers/subagents
PASS mode: after swarm_mode enables, swarm_assign and swarm_open can dispatch
PASS open: coordinator opens board via swarm_assign without trigger word
PASS open: swarm_assign without mode + no board is refused
PASS open: swarm_open tool opens board directly
PASS open: second swarm_assign reuses the active board
PASS prompt: coordinator text identical idle/active and ignores roundNote
PASS prompt: worker role text stable across checkout and round close
PASS failure: worker run error posts notice, records stage/error/partial, wakes coordinator
PASS failure: interrupts announced each attempt, capped at 3, then paused with artifacts
PASS failure: completed worker without report triggers notice + monitor fallback
PASS failure: hasCurrentReport / partialArtifacts helpers
PASS presets: read/find/summary from external JSON
PASS presets: swarm_assign injects defaults, duties/boundaries, and route
PASS presets: unknown preset fails clearly; presetBrief idempotent
INFO default presets file loaded: C:\MAVE\port\whale-pod-v2\presets\presets.json (14 roles)
PASS presets: options.js derives TASK_TYPES/ROLES and real presets file works if present

checks: 24, passed: 24, failed: 0
V2_CHECKS_OK
----- end tests output -----
PASS tests/v2-check.mjs passed (V2_CHECKS_OK)
PASS index.js records latest user message
PASS index.js Config exposes presets_file
PASS index.js keeps /swarm manual command
PASS src/tools.js registers swarm_mode tool
PASS src/tools.js saves the switch via mode.save
PASS swarm_mode stays visible to the root lead when mode is off
PASS src/auto.js gates trigger-word start on mode enabled
PASS src/auto.js no longer ignores mode on trigger-word start

PLUGIN_V2_OK
```

退出码：0。

## 安装到 live profile 的步骤与回滚

以下步骤未在本任务执行（未动 live、未重启 DSH）；由操作者确认后再执行：

```powershell
$live = 'C:\Users\Administrator\.dsh\profiles\desktop\node_modules\@tigaly\dsh-whale-pod'
$src  = 'C:\MAVE\port\whale-pod-v2\plugin'
$bak  = "C:\MAVE\port\whale-pod-v2\backup-live-$(Get-Date -Format yyyyMMdd-HHmmss)"
# 1) 备份 live 插件目录
Copy-Item $live $bak -Recurse -Force
# 2) 仅复制改动/新增源码与入口（保留 live 的 node_modules、lib、locale、docs 等）
Copy-Item "$src\index.js" "$live\index.js" -Force
Copy-Item "$src\src\auto.js" "$live\src\auto.js" -Force
Copy-Item "$src\src\config.js" "$live\src\config.js" -Force
Copy-Item "$src\src\options.js" "$live\src\options.js" -Force
Copy-Item "$src\src\runtime.js" "$live\src\runtime.js" -Force
Copy-Item "$src\src\tools.js" "$live\src\tools.js" -Force
Copy-Item "$src\src\presets.js" "$live\src\presets.js" -Force
Copy-Item "$src\src\prompt.js" "$live\src\prompt.js" -Force
Copy-Item "$src\src\policy.js" "$live\src\policy.js" -Force
Copy-Item "$src\src\failure.js" "$live\src\failure.js" -Force
# 3)（可选）在 live profile 的 cordis.patch.yml 的 agy-swarm config 下增加：
#    presets_file: C:\MAVE\port\whale-pod-v2\presets\presets.json
#    或设置环境变量 WHALE_POD_PRESETS_FILE；不配则默认读上述绝对路径（若存在）。
# 4) 由操作者重启/重载 DSH 后验证 /swarm board、触发词与 swarm_assign。
```

回滚：

```powershell
# 停止/重载 DSH 前恢复备份（仅恢复被改文件即可）
$bak = 'C:\MAVE\port\whale-pod-v2\backup-live-<timestamp>'
$live = 'C:\Users\Administrator\.dsh\profiles\desktop\node_modules\@tigaly\dsh-whale-pod'
Copy-Item "$bak\index.js" "$live\index.js" -Force
Copy-Item "$bak\src\*" "$live\src\" -Force
Remove-Item "$live\src\presets.js","$live\src\prompt.js","$live\src\policy.js","$live\src\failure.js" -Force
# 或整目录回滚：Copy-Item $bak $live -Recurse -Force（保留 live 原 node_modules 时避免覆盖它）
```

本次已确认 live 未被改动：`grep -c TRIGGER_WORDS live/src/auto.js` = 0，`grep -c 'HOST_INTERRUPT_RETRIES = 3' live/src/runtime.js` = 0；`diff -rq` 仅列出上述 6 个修改文件与 4 个新增 src 文件。

## 未验证项与风险

- 未在真实 DSH Host 中加载/运行插件：离线测试用 `registerHooks` 把 `@deepseek-ai/dsh-tools`、`@deepseek-ai/dsh-llm` 指向 tests/stubs；`index.js` 依赖宿主提供的 `@deepseek-ai/cordis`/`dsh-session`/`schemastery`，只做了 `node --check`，未真实 import/启动。
- `plugin/node_modules` 是指向 live 插件 `node_modules` 的 Junction（仅 zod）；安装时不要把这个 Junction 复制到 live，live 目录应保留原 `node_modules`。
- 触发词开板与协调者主动开板现在统一受 `mode.enabled` 门控：mode 关闭时两者都不开板。mode 关闭时协调者仍可见可用 `swarm_mode` 自行开启；开启后 `swarm_assign`/`swarm_open` 在下一次工具装配/调用时按 `available` 动态变为可见可用（本原型用离线 harness 验证了可见性与调用；未在真实 DSH 进程里实测工具热更新时序）。
- `swarm_mode` 的保存依赖 `mode.save` + `ctx.sessions.flush` 与 projection 同步更新；`flush` 缺失时按 best-effort 忽略，此时立即读取 `mode.enabled` 可能仍是旧值（真实宿主 `ctx.sessions.flush` 存在，与 `remote.setMode` 同一路径）。`swarm_mode` 只改当前会话开关，不停止已开启的 board，也不影响其他会话。
- mode 关闭时 `sectionText` 对无 board 的根会话仍返回空串，协调者主要靠 `swarm_mode` 的工具描述得知可自行开启；若模型忽略工具描述，仍可能需要用户提示或 `/swarm` 命令兜底。
- 预设注入仅覆盖 `swarm_assign` 的 worker（不支持 verifier preset、`swarm_manage revise` 追加 preset）；`defaultModel` 仍受 DSH 子代理模型授权列表与 `blockedModels` 校验，未授权会按现有错误拒绝；预设的 `triggerWords` 字段未用于自动开局（触发词由 `auto.js` 常量决定，与 presets.json 中的列表当前一致）。
- `options.js` 的 `configurationOptions` 增加了 `presetsSource`/`presetsError` 及 role 的 `defaultModel`/`duties` 等字段，设置页 UI 未改，旧前端应忽略未知字段；若前端严格校验字段需后续适配。
- 无报告提醒/中断重试会增加协调者唤醒次数；中断计数内存态在重启后通过 board notice 计数恢复，极端情况下（board 帖被截断/旧板）上限判断可能不精确。
- 未做 `npm pack`/插件包完整性校验，也未在 DSH 设置页验证预设下拉；live profile 安装后需真实 DSH 冒烟。

PLUGIN_V2_DONE
