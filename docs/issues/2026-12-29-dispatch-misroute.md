# 2026-12-29 大总管派活派错会话：复盘与防错派修复

## 现象与影响

2026-12-29 17:44 老板要求把「大总管漏读新会话/重复跟踪」整理给大总管开发维护。大总管在 17:47:59 调 `dazongguan_dispatch send agent=dsh existingTaskId=task-1798537668553-1030 cwd=D:/DSH Workspace/dsh-dazongguan`，**没有传 `session`**，结果 agent-mesh 在 `D:/DSH Workspace/dsh-dazongguan` 新建了 headless 会话 `session-a99ac07f-b449-4294-bf91-da14b3c5fc84`（17:48 起只读排查），并不是原维护会话 `session-7d376310-77e3-4143-9206-a6038f045a8a`《大总管开发和维护》。

17:51 老板追问「你交给哪个 agent 的哪个会话开发了？为什么我在原会话没看到」。随后抢救过程中又因同样漏传 session，在 17:53:08 误新建第二个 headless 会话 `session-5f962a65-6765-4e43-b38e-e6845647a53e`；17:52:57 的停止消息也因没带 session 又新建了 `session-83b3715f-79a8-475e-90bd-d2672bf229d9`。17:53:53 大总管带 session 向 a99/5f 发停止消息时，二者正被运行中的 headless 任务持有写句柄，报 `session ... is already owned by an active write handle`。17:54 大总管手动终止了两个误开任务进程（只做只读检查，没有代码改动），17:55:23 带正确 `session=session-7d376310...` 重发才回到原维护会话；该会话当时还遇到 opencode-go 429，17:57:00 带原 session 重发后原会话开始正常执行。整个过程浪费约 9 分钟、留下 3 个临时会话、污染过 task-1030 的 `nextStep/error`，并生成了需要手工清理的 `task-mesh-*` 卡片。

## 真实证据

- 大总管 owner 会话日志（`C:/Users/tanso/.dsh/sessions/--D-DSH~0020Workspace--/session-a24b5162-1bd1-4c19-b21a-38dec2ba27c3/session.v4.jsonl.zstd`）17:47:59 `dazongguan_dispatch` 调用参数：`action=send, agent=dsh, existingTaskId=task-1798537668553-1030, cwd=D:/DSH Workspace/dsh-dazongguan`，无 `session`；17:53:08 重发同样无 `session`；17:53:53 才出现带 session 的停止请求；17:55:23 首次带正确原会话 id。
- agent-mesh 任务文件 `C:/Users/tanso/.dsh/agent-mesh/data/tasks/`：
  - `t_my8iwb1n_7bd67a`：17:47:59 创建，message=根因分析与修复，`session: null, cwd: D:/DSH Workspace/dsh-dazongguan`，17:55:01 error（被终止时 422s）。
  - `t_my8j2phd_af1089`：17:52:57 创建，`session: null`，停止/交接消息，执行 9970ms 后 done，实际落到新会话 83b。
  - `t_my8j2xju_99bf58`：17:53:08 创建，message=再次派给原维护会话，`session: null, cwd: D:/DSH Workspace`，17:55:01 error（113s），落到新会话 5f。
  - `t_my8j3wm1_afb265` / `t_my8j3wmk_382bb5`：17:53:53 带 session=a99/5f 的停止消息，均 error：`session ... is already owned by an active write handle`。
  - `t_my8j5tew_dedcae`：17:55:23 带 `session=session-7d376310...`，status done，result `injected: true, transport: dsh-plugin-ipc`。
  - `t_my8j7wnx_57fa9c`：17:57:00 带原 session，done，`injected: true`。
- 网关日志 `C:/Users/tanso/.dsh/agent-mesh/logs/gateway.log` 对应 17:47:59–17:57:00 的 task start/error/finish 记录。
- 真实 `tasks.json` 当时 task-1030 被写成 doing/waiting 多次，`nextStep` 曾带子进程错误正文；`task-mesh-t_my8j2phd_af1089`、`task-mesh-t_my8j7wnx_57fa9c` 由 send 自动建卡后被大总管手工删除。21:00 后 task-1030 为 review，`dispatchSession=session-7d376310...`，`continued=true`，error 已清空。

## 根因（不只是"模型疏忽"）

1. **工具没有强制执行"同一任务回原会话"**：`index.js` 的 `dazongguan_dispatch send` 在带 `existingTaskId` 时只校验任务存在/未归档/未暂停，未校验 `agent` 是否与原任务一致，也未从任务记录的 `dispatchSession/sessionId/sessionIds/sessionKeys` 自动解析原会话；`args.session` 为空时直接向 mesh 发请求。`buildDispatchLink` 还把本次 `session`（空）覆盖写回任务 `dispatchSession`，丢失续接信息。
2. **DSH 无 session 的派活默认是隐蔽的新会话，但回复却让人误以为已续接**：agent-mesh 对 dsh 在 `session` 为空时会新建 headless 会话（cwd 由请求或默认决定）；工具返回却是「已派给 dsh…已关联回原任务 task-1030，不另建卡」——大总管以为已完成交回，实际新开错误会话。`session` 字段非必填，也没有针对 dsh 的拒绝/确认门。
3. **大总管找不到原维护会话**：`dazongguan_dispatch action=sessions agent=dsh` 原来直接调用 mesh `/agents/dsh/sessions`，返回 `supported:false`（session listing not implemented for dsh）；`action=agents` 的「任务归口」只给当前任务相关候选，不含无任务绑定的「大总管开发和维护」会话，且 mesh 报告的 `dsh` 默认 cwd 为 `D:\knowledge`，容易误导新会话的 cwd 选择。实际上本地 `ledger.sessionMeta` 里已有 `session-7d376310... | 大总管开发和维护 | D:\DSH Workspace | 21:05`，完全可被列出。
4. **错误文案/自动建卡放大噪声**：带 `existingTaskId` 时即使没带 session 也回复「已关联回原任务…不另建卡」；不带 `existingTaskId` 的控制/停止消息只要有 send 成功就自动建 `task-mesh-*` 卡片（本次实际产生 2 张，需要人工删除）。同时派活跟踪在任务失败时把子进程错误正文写入任务 `nextStep`，会污染看板说明。

## 修复设计（已实现）

### 1. 新增 `lib/dispatch-route.js`（纯函数，可测）

- `normalizeAgentName(agent)`：兼容 `dsh · cordis`、`d70/opencode`、`opencode/game-build`。
- `originalSessionOfTask(task)`：按 `dispatchSession` → `sessionId` → 唯一 `sessionIds` → 唯一 `sessionKeys` 顺序解析原会话；多会话且无明确优先级时返回 ambiguous。
- `planDispatchRoute({existingTask, agent, session, newSession, cwd})`：
  - `existingTask` 原负责 agent 与本次 `agent` 不同 → **拒绝（禁跨 agent 改派）**；
  - 带 `session` 但与原会话不一致 → **拒绝**，提示回原会话或显式 `newSession:true`；
  - 带 `existingTaskId` 未带 `session` 且任务已有原会话记录 → **自动沿用原会话**（`autoSession:true`）；
  - 任务有派活记录但查不到原会话、或任务还没绑定会话就派 dsh、或没有 existingTask 直接派 dsh 且没带 session → **拒绝并明确指引**：先 `dazongguan_dispatch action=sessions agent=dsh` 找原会话并带 session；若确属全新任务/原会话过长要新开会话，必须显式 `newSession:true` + `cwd`（dsh），并在 message 附总结/目录/已有文档；
  - 同时传 session 与 newSession:true → 拒绝；
  - 其他 agent 首次派活无 session 允许新建，但回复会明确标「⚠ 新建会话（不是续接）」。
- `recentAgentSessions(ledger, agent, limit)`：从 `ledger.sessionMeta` 列出近期会话（标题、更新时间、cwd）。

### 2. `index.js` `dazongguan_dispatch`

- schema 新增 `newSession` boolean 与完整描述；`tool-help.js` 同步更新。
- `action=sessions`：mesh 支持则沿用；不支持（如 dsh）时**用本地「了解你」会话索引列出最近 12 个会话**（标题/时间/工作区/id），并明确「续接必须带 session=<id>；不带会新建」。`action=agents` 末尾增加防错派提示，并引导先查 sessions。
- `send` 先经 `planDispatchRoute`，被拒绝时不发 mesh；自动续接时 body 带原会话、不传错误 cwd；返回文案区分「已自动续接原会话 X」/「已续接会话 X」/「⚠ 新建会话（不是续接）」。
- 审计 `dispatch`/`dispatch_resumed` 记录 session、autoSession、newSession、existingTaskId，不再只写 session yes/no。
- `lib/resume.js` `buildDispatchLink`：自动续接写 `dispatchSession/continued:true/dispatchResumed:true/sessionAuto:true`；显式新会话写 `explicitNewSession:true/continued:false/dispatchResumed:false` 并把原会话保留到 `previousDispatchSession`；没带 session 的续派不再把原 `dispatchSession` 覆盖为空。

### 3. 测试与边界

新增 `test/dispatch-route.mjs` 7 项，覆盖：
- 原会话解析优先级/多会话 ambiguous；
- existingTask 自动回原会话；错 session 拒绝；跨 agent 改派拒绝；
- 事故原型 `existingTaskId=task-1030, agent=dsh, 无 session` → 拒绝并指引用 sessions；
- 显式 `newSession:true` + cwd 才允许新开；无 cwd 拒绝；有派活记录但原会话丢失不静默新建；session+newSession 冲突拒绝；
- 其他 agent 首次派活/显式新会话行为；
- `recentAgentSessions` 能从索引找到「大总管开发和维护」且按时间排序/过滤；
- `buildDispatchLink` 新字段不覆盖原关联；
- 工具源码包含守卫、索引兜底、明确文案与帮助。

## 验证证据

- `node test/dispatch-route.mjs`：7 项通过；`npm test` **23 套全部通过**（EXIT=0，日志 `D:/DSH Workspace/.tmp/npm-test-dispatch-route.log`），原有 22 套无回归。
- 热重载后只读实测（2026-12-29 22:24–22:25，提交 9634014/c11a230 生效后）：`dazongguan_dispatch action=sessions agent=dsh` 返回 12 条近期 DSH 会话，包含 `session-7d376310-77e3-4143-9206-a6038f045a8a · 大总管开发和维护 · 2026/12/29 22:03:18 · D:\DSH Workspace`，以及简历更新 `session-33b65ffa…`、`session-d078a364…` PPT 等；`action=agents` 输出新派活规则（已绑定原会话 id、带 existingTaskId 自动沿用、必须显式 `newSession:true` + `cwd` 才新开、dsh 不带 session 默认拒绝、回复明确写续接/新建）与末尾防错派提示。只读调用，未调用 send，不产生新派活/新卡/新会话。
- 事故后真实看板/会话：误开的 a99/5f/83b 已停止且未改文件；task-1030 现有 `dispatchSession=session-7d376310...`，后续若大总管再不带 session 续派会由工具自动沿用原会话，不会再新开 headless 会话。

## 仍存在的边界（非本次自动处理）

- `session ... is already owned by an active write handle` 说明 agent-mesh 0.2.2 对正在运行的 headless 会话不能再注入二次消息/中止；本插件无法通过 HTTP 取消。防错派后不应再产生这类临时 headless 任务；若确实需要中断，仍按既有运维方式处理（本插件不自动 kill 进程）。
- 显式 `newSession:true` 新开的会话 id：**已自动回写**（2026-12-29 23:xx 老板确认第 2 点需要后补充）——`send` 在任务上记 `dispatchCwd/dispatchMessageHash/dispatchStartedAt/pendingSessionBind`；`trackDispatchTasks` 识别到 `result.sessionId` 直接写回，DSH headless（result.sessionId 为 null）则按派活开始时间±15s + cwd + 首条用户消息 hash 从 DSH 会话日志认领新会话，写回 `dispatchSession`、`continued:true`、清 `pendingSessionBind`、记 `sessionBoundAt` 并审计 `dispatch_session_bound`。新会话还没生成日志时下一轮跟踪重试；原会话仍保留在 `previousDispatchSession`。
- 建议后续（不在本次改动）：agent-mesh 后端增加 DSH session listing / running task cancel 接口，并把 DSH 默认 cwd 与实际桌面工作区对齐。

## 收尾状态（2026-12-29 22:25）

- 代码/文档提交：`9634014`（fix: guard dispatch routing to original sessions and expose DSH session lookup；含 lib/dispatch-route.js、index.js、lib/resume.js、lib/tool-help.js、test/dispatch-route.mjs、README/CHANGELOG/DETAIL/本复盘）与 `c11a230`（fix: align injected dispatch guidance with anti-misroute rules；同步 lib/insight.js 的 action=agents 注入指引与 test 校验、README 变更记录）。推送 origin/main（推送遇一次 TLS 握手失败后重试成功；最终以 git status clean/远端 main 为准）。
- 最终测试：`npm test` **23 套全部通过，EXIT=0**，日志 `D:/DSH Workspace/.tmp/npm-test-dispatch-route-final.log`（smoke 19、task-runtime 9、nightly 6、session-rollover 6、engine 55、session-flow 5、insight 23、watch 12、mesh 9、backup 9、experience 9、maintenance 16、progress 16、workspace-compat 4、cards 5、alerts 8、tool-deps 8、discovery 17、session-merge 9、dispatch-route 8；sync/client-smoke/render 无 checks 计数但退出 0）。
- 热重载：`plugin_manager set_plugin include:dazongguan` 停用→启用均 `application=applied`，未重启 DSH；`lib/insight.js` 注入的新派活规则与 `dazongguan_dispatch` 新工具描述/守卫生效；只读验证 action=sessions/agents 输出如上；未调用 send、未改真实 store/tasks（仅正常调度与读取）。
- 仍待老板决定/上游能力：① 是否让 agent-mesh 上游增加 DSH session listing 与运行中 headless 任务取消接口（当前本插件只能从了解你索引列近期 DSH 会话，无法取消 active write handle 占用的运行任务；本插件不自动 kill 进程）；② 误开的历史临时会话 a99/5f/83b 及临时卡是否清理由老板决定（本次未删用户数据/会话）；③ 显式 `newSession:true` 新开会话的新 session id 目前不自动回写（保留 previousDispatchSession，后续可从 action=sessions/派活结果确认再带 session）；④ 本次未发版（仍 0.3.0），后续是否发版由老板决定。

## 补充：显式新开会话 id 自动回写（2026-12-29 23:xx，老板确认「2. 需要」）

- 实现：新增 `lib/dispatch-session-bind.js`（`dispatchMessageHash` 归一 CRLF/尾空白；`findNewDshSession` 只读 DSH 会话日志，按派活开始时间±15s、cwd 归一比较、首条用户消息 hash 精确匹配、排除 `previousDispatchSession` 认领新会话；mtime 先筛避免读老会话）；`index.js` send 记录 cwd/messageHash/dispatchStartedAt/pendingSessionBind；`lib/resume.js buildDispatchLink` 持久化这些字段；`lib/engine.js trackDispatchTasks` 对显式新会话（或 pendingSessionBind）优先采用 mesh `result.sessionId`，DSH headless 用日志认领，回写 `dispatchSession`、`continued`、`sessionBoundAt`、清 pending、审计 `dispatch_session_bound`。
- 验证：`test/dispatch-route.mjs` 增至 8 项（新增 hash/日志匹配/排除旧会话/时间窗/错误 cwd 单测）；`test/engine.mjs` 增至 55 项（新增真实 fixture 模拟 trackDispatchTasks：mesh result.sessionId=null 时仍从日志认领 `session-bind-new-1` 并回写、保留 previousDispatchSession、审计 source=dsh-log）；全量 `npm test` 23 套全部通过 EXIT=0（日志 `.tmp/npm-test-dispatch-route-final.log` 重跑后更新为最终版）。
- 边界：若新会话启动失败未生成会话日志，pendingSessionBind 保持 true，下轮或人工用 action=sessions 确认；DSH `createdAt`/文件 mtime 使用真实时钟，日志首次消息须为派活消息（当前 DSH headless 实测一致）。

## 老板三条指示落实（2026-12-29 23:34）

1. 「1.的意思是 agent-mesh 要升级？」——澄清：若要把 DSH session listing 和运行中 headless 任务取消做到上游原生，确实需要修改并升级 agent-mesh（当前 0.2.2，仓库 `D:/DSH Workspace/agent-mesh-antigravity/repo`）；本轮**没有升级/改动 agent-mesh**：DSH 会话列表已由本插件从了解你索引兜底，只有 active write handle 占用时的取消能力本插件做不到。是否另行升级由老板决定。
2. 「2.需要」→ 已实现显式 `newSession:true` 新开会话 id 自动回写（commit `42e42de`，见上节补充）；full npm test 23 套 EXIT=0。
3. 「3.归档即可」→ 已于 23:34:06 通过宿主官方 `workspaceRegistry.archiveSession(id)` 归档三条误开历史会话：`session-a99ac07f-b449-4294-bf91-da14b3c5fc84`、`session-5f962a65-6765-4e43-b38e-e6845647a53e`、`session-83b3715f-79a8-475e-90bd-d2672bf229d9`；`C:/Users/tanso/.dsh/storages/workspace.json` 的 `global.archivedSessionIds` 三条均为 true，会话日志文件保留未删（未动 DSH 日志内容）；审计 `session_archived_manual` 3 条。`dazongguan_dispatch action=sessions agent=dsh` 现会过滤已归档会话（readDshArchivedIds），归档后不再列为候选。

### 最终追加提交与验证（23:36）

- `42e42de` feat: bind explicit new-session dispatch ids back to tasks；`1dae53b` fix: exclude archived sessions from dispatch lookup and record archive closeout；均已推送 `origin/main`，工作区 clean。
- 最终 `npm test` **23 套 EXIT=0**（日志 `D:/DSH Workspace/.tmp/npm-test-dispatch-route-final.log`；engine 55、dispatch-route 8、session-merge 9、insight 23、progress 16 等）。
- 最终热重载 applied（未重启）；只读 `dazongguan_dispatch action=sessions agent=dsh` 返回 12 条近期会话，**已不含归档的 a99/5f/83b**，含 `session-7d376310… · 大总管开发和维护` 等；未调用 send。临时用于归档的 `dazongguan_session action=archive_sessions` 入口未进入提交（已从工作树撤回，正式工具仅 status/rotate）。
