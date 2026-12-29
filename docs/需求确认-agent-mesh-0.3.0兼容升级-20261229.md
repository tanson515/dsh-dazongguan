# 大总管升级支持 agent-mesh 0.3.0（DSH 0.4 兼容 + 原生 DSH 会话列表 + 运行任务取消）

- 日期：2026-12-29
- 依据：老板指示原文「你给dsh对应专门开发和维护agent-mesh的会话发提示词叫它升级，并且兼容0.4.0版本。然后你在它升级好agent-mesh后，查清楚它怎么升级的然后你继续升级大总管支持这个特性。」
- 状态：大总管侧实现/测试/文档完成；本机生效与 agent-mesh npm 0.3.0 发布目前卡在老板 npm 2FA（见第 5 节）。

## 1. 第一步：改造 agent-mesh 的会话已完成 0.3.0

已通过 `dazongguan_dispatch` 派给原维护会话 `session-6e5d4681-ec2b-41db-b6b3-e06fe6c931ad`《agent-mesh开发和运维》（没有新开会话）；该会话回报报告 `D:/DSH Workspace/agent-mesh-antigravity/upgrade-report-20261229.md`，源码仓库 `D:/DSH Workspace/agent-mesh-antigravity/repo`：

- 版本 **0.3.0**；提交功能 `237c02f` + 文档修正 `069b5e2`（HEAD/main/tag `v0.3.0` 均指 `069b5e2`），已推 GitHub、创建双语 Release `v0.3.0`。
- **DSH 0.4 兼容**：`engines.dsh` 改为 `>=0.2.3 <0.5.0-0`；插件 inject 增加 `workspaceRegistry`；对照 `@deepseek-ai/dsh@0.4.0-rc.2` 升级指南与类型/实现，所用 `webServer.register`、`sessionController.prompt|state|list`、`sessionQuery.readSurface|readSession|readTitleSnapshots`、`workspaceRegistry.archivedSessionIds` 一致；**仅源码/接口核对，未在 DSH 0.4 真实宿主实机验证**（本机仍是 DSH 0.3.0-rc.5，0.4.0 正式版未发）。
- **新增原生 DSH 会话列表**：`GET /agents/dsh/sessions?limit=N`，DSH 插件内经 Node IPC 调原生 `sessionController.list` + `sessionQuery.readTitleSnapshots`，剔除空白/归档会话，只读；独立 gateway 无 DSH 插件 IPC 时返回 `supported:false`。
- **新增运行任务取消**：`POST /tasks/:id/cancel`，只取消 agent-mesh 自己启动的本地 headless 子进程任务（hermes/codex/antigravity CLI/dsh headless），只杀该任务登记的 child 进程树；task 新终态 `cancelled`，`/tasks/:id` 增加 `cancellable/cancelledAt/cancelReason`；opencode HTTP / antigravity-desktop / dsh 桌面 IPC / remote 返回 409 `not_cancellable`；重复取消幂等 200。
- **新会话 id**：dsh headless 改 `--json` 解析 `session/final` 回填新 `sessionId`；大总管跟踪优先用该 `result.sessionId`，旧 0.2.2 仍保留日志认领兜底。
- **发布状态**：npm `latest` 仍 0.2.2；0.3.0 的旧 staged `d365d00f-03ec-48e7-94bc-53d98bff0f80` 文档措辞为修正前版本，维护会话建议老板先 reject，再从 `069b5e2` 重新 stage 并经 2FA 批准。本机 profile/4317 网关仍 0.2.2，**新接口尚未在本机生效**；未重启 DSH。

## 2. 大总管侧升级范围与设计

大总管 `dsh-dazongguan` 保持 DSH `engines` 为 `>=0.3.0-rc.1 <0.5.0-0`；对 agent-mesh 兼容旧网关并优先新特性（功能探测，不硬依赖 0.3.0 运行中）：

1. **`action=sessions agent=dsh` 优先原生**
   - `lib/dispatch-route.js` 新增 `formatDispatchSessions()`：兼容 0.3.0 的 `id/title/updatedAt(毫秒)/cwd/running` 与旧字段 `name/updated`，统一输出 `id · 标题 · 时间 · cwd · [运行中]`。
   - `index.js`：mesh `/agents/<agent>/sessions` 返回 `supported:true` 时直接使用并标「agent-mesh 原生列表」；0.2.2 或独立 gateway 返回 `supported:false` 时继续回退本地「了解你」会话索引（仍过滤已归档、脱敏不变）。不新增任何 DSH 会话写入。
2. **新增 `dazongguan_dispatch action=cancel taskId=...`**
   - `taskId` 可为 agent-mesh 任务 id；也接受带 `meshTaskId` 的本地大总管任务 id（自动解析）。
   - 调用 `POST /tasks/<id>/cancel`；`meshFetch` 错误对象保留 `status/data`（消息格式 `mesh 409: ...` 不变），便于给出精确中文说明。
   - 成功 `status=cancelled`：`taskCancelPatch()` 同步本地任务：`meshStatus:'cancelled'`、`cancelledAt/cancelReason`、`trackedDone:true`、`notified:true`；活动卡（todo/doing）→ `waiting`，`nextStep='本次派活已取消；如需继续请重新派活。'`；review/done/paused 不覆盖原状态；记审计 `dispatch_cancelled`。
   - 失败：`dispatch_cancel_failed` 审计；旧 0.2.2 网关路由 404 且任务存在 → 明确「当前网关不支持取消，需要 0.3.0+；本次未取消」；任务不存在 → 明确提示；409 → 若 `cancellable:false` 说明只支持 agent-mesh 本地 headless 子进程任务（桌面 IPC/opencode/antigravity-desktop 不可取消），done/error/cancelled 说明无需取消。绝不误报成功、不 kill 非本任务进程。
3. **跟踪器兼容 `cancelled`**
   - `lib/mesh.js` `meshStatusToTaskStatus('cancelled')='waiting'`；`trackDispatchTasks` 不再把 resumed 任务在 cancelled 时强改 doing；写 `nextStep` 已取消、`trackedDone:true`、`notified:true`（不发送“任务完成”通知）、写 `cancelledAt/cancelReason`、清 error，审计 `dispatch_tracked_cancelled`。
4. **依赖范围**：`package.json` 的 `@tanson515/agent-mesh` 从 `^0.2.2` 改为 `^0.2.2 || ^0.3.0`（0.3.0 上线前安装仍解析 0.2.2，上线后自动可采用 0.3.0；旧网关继续可用）。未改 dsh-shared-memory。
5. **帮助/提示词**：`lib/tool-help.js`、`lib/insight.js buildAgentDirectory`、`index.js` 工具描述/`action=agents` 提示同步：DSH 会话优先 agent-mesh 0.3.0+ 原生，旧网关回退了解你索引；cancel 用法/限制；`status` 输出增加 `cancellable/cancelledAt/cancelReason`。

### 接口契约（大总管消费）

- `GET /agents/dsh/sessions?limit=10` → `{agent:'dsh', supported:true, sessions:[{id,title,cwd,updatedAt,createdAt,running?}]}`；旧网关/独立网关 `supported:false` → 回退本地索引。
- `POST /tasks/:id/cancel` → 200 `{id, agent, status:'cancelled', cancelledAt, cancelReason, cancellable:false, result, error...}`；404 `{error:'task not found'}`（旧网关路由缺失也为 404，需再查 `/tasks/:id` 区分）；409 `{error:'not_cancellable', status, message}`。
- `GET /tasks/:id` 新字段 `cancellable`, `cancelledAt`, `cancelReason`。

## 3. 非目标 / 不做

- 不重启生产 DSH；不发版大总管；不改真实用户数据/历史会话；不改 agent-mesh 仓库（该仓库已由维护会话完成）；不绕过 npm 2FA 或代替老板操作；不承诺取消桌面 IPC 注入/opencode/antigravity-desktop 任务；不在 DSH 0.4 实机验证前宣称 0.4.0 已实机通过。

## 4. 验证

- 单测/集成：`test/dispatch-route.mjs` 9 项（新增 format/cancel patch/源码断言）、`test/mesh.mjs`（新增 cancelled 映射、409 详情保留）、`test/engine.mjs` 56 项（新增 cancelled 跟踪：waiting/停止跟踪/不发通知/审计）；全量 `npm test` 23 套见日志 `D:/DSH Workspace/.tmp/npm-test-dazongguan-mesh030.log`。
- **隔离真实网关实测**：`.tmp/verify-dazongguan-mesh030.mjs` 启动 agent-mesh 0.3.0 仓库 gateway 于临时端口（不动 4317、不读真实用户数据），用大总管 `meshFetch` 发 fake DSH headless 长任务 → 得到 running/cancellable=true → `POST /tasks/:id/cancel` → 200 cancelled/cancelReason=user/cancelledAt，fake 子进程被杀、gateway 健康、重复取消幂等；结果 PASS。
- **线上旧网关实测（热重载后）**：4317 仍 0.2.2，`action=sessions agent=dsh` 回退了解你索引；`action=cancel` 对不存在/旧网关任务返回明确不支持提示且不修改真实任务（见提交后回执/收尾记录）。

## 5. 未完成 / 阻塞 / 需老板决定

1. **agent-mesh 0.3.0 本机生效**：npm 旧 staged `d365d00f-03ec-48e7-94bc-53d98bff0f80` 建议先 reject，再由维护会话从 `069b5e2` 重提 0.3.0 stage，老板 2FA 批准；之后按 plugin_manager 流程升级本机 profile（能热加载就热加载，若需重启必须先问老板）。在 npm 批准前本机 4317 无新路由，大总管新特性已做好但走旧网关回退路径。
2. **DSH 0.4.0 实机验证**：本机 0.3.0-rc.5；需老板决定是否升级 DSH 到 0.4.0-rc.2/GA（0.4 单向升级 workspace/schedule 到 v3，必须先备份）。agent-mesh 已做源码/接口兼容核对，实机待验证。
3. 大总管未发版、未重启 DSH、未改真实任务/会话。

## 变更记录

- 2026-12-29：创建本文档，记录老板指示、agent-mesh 0.3.0 升级事实（来自维护会话报告/提交）与大总管消费设计/接口/验证/阻塞；依据：老板 2026-12-29 指示及 agent-mesh 维护会话交接报告 `upgrade-report-20261229.md`。

### 最终线上核对（2026-12-30 00:0x，热重载后）

- 本机 4317 `/health` 仍为 `version:"0.2.2", ipc:true`；`/agents/dsh/sessions?limit=2` 仍 `supported:false`（未绕过 npm 2FA/未擅装 0.3.0）。
- `dazongguan_dispatch action=sessions agent=dsh` 实测走本地「了解你」索引回退，返回 12 条，含 `session-6e5d4681… · agent-mesh开发和运维` 与 `session-7d376310… · 大总管开发和维护`；不显示已归档三条。
- `dazongguan_dispatch action=cancel taskId=t_my8vh61a_df8954`（旧网关已有任务）实测返回：`当前 agent-mesh 网关不支持取消运行中任务（路由不存在，需要 0.3.0+）；任务 t_my8vh61a_df8954 仍存在，status=done。本次未取消。` 未误报成功、未改任务；审计记 `dispatch_cancel_failed`。
- 新特性在 0.3.0 网关生效路径已由隔离真实 0.3.0 gateway 契约实测覆盖；待 npm/本机 0.3.0 生效后可再做一次线上 `action=sessions` 原生 & `action=cancel` 实测。
- 最终提交 `cc71533` 已推 origin/main；全量 23 套测试 EXIT=0；热重载 applied、未重启 DSH、未发版、未改真实任务/会话。

### npm 发布与本机安装进展（2026-12-30 01:03）

- 老板回复「过了npm」后实测：`npm view @tanson515/agent-mesh version = 0.3.0`、`dist-tags.latest = 0.3.0`（发布时间 2026-12-30 01:00:49 +08，shasum `60365a1193a6a21d865446e23106479eb6969cf3`）；维护会话核验：老板直接批准了旧 staged（未 reject），npm 包内代码/配置/locale 与仓库 `069b5e2` 完全一致，仅 README/README.en/CHANGELOG 是修正前 3 行措辞；GitHub main/tag/Release 为修正版 `069b5e2`。
- agent-mesh 维护会话已备份 profile，经 `plugin_manager remove_bundle @tanson515/agent-mesh`（applied，旧 0.2.2 网关停止）→ `install_bundle @tanson515/agent-mesh@0.3.0`（changed=true，**application=restart-required，reason=package-moved**）：本机 profile 已 installed 0.3.0（package.json spec 0.3.0，node_modules 代码哈希与仓库一致），但新插件尚未加载；**4317 当前 NOT LISTENING**，DSH 主进程未重启（遵守不擅自重启）。
- 大总管已升级支持（`cc71533`/`b81600f`）；等老板手动重启 DSH 使 agent-mesh 0.3.0 生效后，立即做线上验收（`/health`=0.3.0、`/agents/dsh/sessions` 原生、大总管 action=sessions 原生路径、action=cancel 真实 409/成功路径）。重启前大总管 dispatch 暂不可用属于升级窗口。
- DSH 0.4 仍仅源码/接口核对，未实机；npm 包内旧文档措辞是否后续发补丁版由老板决定。

## 变更记录

- 2026-12-30 01:03：记录老板「过了npm」后的 npm 0.3.0 发布、包内容核验、本机 profile 安装 0.3.0 与 restart-required/4317 暂未监听状态，以及待老板重启后验收步骤。依据：npm 实测、agent-mesh 维护会话报告/本会话热重载与网关检查。

## 重启后线上验收（2026-12-30 01:12–01:20）

- 老板手动重启后实测：`GET http://127.0.0.1:4317/health` → `ok:true, version:"0.3.0", ipc:true, managedBy:"dsh-plugin"`，agents 含 hermes/opencode/dsh/antigravity/antigravity-desktop；profile installed 0.3.0。
- `GET /agents/dsh/sessions?limit=5` → `supported:true`，原生返回 `session-7d376310… 大总管开发和维护 cwd D:\DSH Workspace running:true`、`session-6e5d4681… agent-mesh开发和运维` 等；**新特性线上生效**。
- 线上首测发现：原生列表混入多条 `mnemon-run-v1-*`《Mnemon skill review》内部运行会话，且 `limit=50` 仍会被它们挤占、挤掉较早真实会话。大总管修复：`lib/dispatch-route.js` 新增 `isInternalDshSession/visibleDshSessions`（过滤 `mnemon-(run|review|review-owner|task)-v*`）；`index.js` 原生请求 `limit=50`→过滤→最多 12 条，不足时用本地「了解你」索引补足（原生字段优先），提交 `1b6497c` + `5e6a6bf`。
- 最终 `dazongguan_dispatch action=sessions agent=dsh`（热重载后）实测返回 12 条干净会话：前 7 条原生优先（`大总管开发和维护` 带「运行中」、`agent-mesh开发和运维`、简历更新等），后补本地索引（PPT、大总管观察期复盘、宣传视频等），**无 mnemon-run-* 噪声、无已归档三条**。
- `dazongguan_dispatch action=cancel taskId=t_my8vh61a_df8954`（已完成任务）在 0.3.0 网关实测 → `任务 t_my8vh61a_df8954 已是 done 状态，无需取消；未修改本地任务。` 证明 0.3.0 cancel 路由已生效、大总管正确解析 409 且不误报/不改任务。**成功取消运行中任务的真实路径**此前在隔离真实 0.3.0 gateway 已 PASS（PASS: fake 子进程被杀、状态 cancelled、幂等；日志 `D:/DSH Workspace/.tmp/verify-dazongguan-mesh030.mjs`）；线上未故意制造真实 headless 任务，以免多开用户会话。
- 回归：`npm test` **23 套 EXIT=0**（最新日志 `D:/DSH Workspace/.tmp/npm-test-dazongguan-mesh030.log`，engine 56、dispatch-route 9、mesh 等）；`node .tmp/check-readme-bilingual.mjs` 通过；README 无禁用词。
- npm 0.3.0 包由老板直接批准旧 staged，包内 README/CHANGELOG 仍为修正前 3 行措辞（代码/配置/locale 与仓库 069b5e2 一致）；GitHub main/tag/Release 为修正版。本机 DSH 仍 0.3.0-rc.5；DSH 0.4 实机未验证，待老板决定升级 DSH 后再验。
- 最终提交：`1b6497c`、`5e6a6bf` + 本收尾文档提交，均已推送 origin/main；未重启 DSH（由老板手动重启）、未改真实用户任务/会话（验收时任务卡状态仅按升级结果更新）、未发版大总管。
