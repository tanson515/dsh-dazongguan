# 变更记录

## 0.2.0（开发中）

### 新增
- 事件引擎：Trigger / Event / Decision / Action + 审计（`lib/engine.js`、`lib/store.js`）。
- 默认事件 E1–E8（晨间巡检、心跳巡检、重要邮件、订阅源新文章、行为洞察、会话卡在等确认、任务完成/失败、自定义 watch）。
- 来源：邮件（IMAP，headers/body 可配）、RSS/Atom、Hacker News、本地 DSH 会话、微博热搜、B站热门（知乎热榜需登录态）。
- LLM 层（`lib/llm.js`）：用 DSH 默认模型做「值不值得说」判断、行为洞察语义总结、邮件回复/草稿；token 预算可配（默认无限）。
- 动作 A0–A4：收件箱 / 投递会话 / 新建会话执行 / 通知 Webhook / 工具动作（`mail.reply`、`mail.draft`）。
- 权限 L0–L4：默认 L0–L2 自动、L3 逐次确认、L4 禁止；均可在设置里调整。
- 任务看板（任务总账）与任务巡检（E6/E7）。
- 跨设备同步 / 多用户：`lib/sync.js` + `scripts/sync-server.mjs`（每用户 token）。
- 面板：收件箱 / 事件 / 任务 / 设置 + 首次使用引导。
- 左侧面板入口：`sidebar.panellist`（id=dazongguan，order=30）+ `main`（key=dazongguan），与插件市场 / 自动化任务 / 代码评审同排。
- 会话通知：首次使用自动新建长期会话「大总管」；巡检/事件按批合并成一条消息投递到该会话并询问怎么处理（内置事件默认动作 A1）。
- 会话通知修正：投递消息带 `source.kind = schedule`（调度上下文，不显示成 user 消息），文本为给会话 agent 的巡检指令，由「大总管」回复老板；旧会话自动归档。
- 知乎热榜：可用 `zhihu-cli auth import` 的登录态（读取 `~/.zhihu-cli/config.json` 的 Cookie）拉取；无登录态时保持原行为。
- X 时间线来源：通过 `xreach-cli`（`~/.config/xfetch/session.json` 登录态）拉取首页时间线；设置页与社交触发平台选择里加了 X。
- 行为洞察升级为「工作台账」：读 DSH / opencode / Hermes 三个 agent 的会话，LLM 总结每个会话在做什么工作，把同一件事的多个会话归并成工作项（进行中 / 已完成 / 搁置），存 `ledger.json`，面板新增「台账」页。
- 工具：`dazongguan_status` / `_run` / `_inbox` / `_ack` / `_confirm` / `_watch` / `_task` / `_prefs`。
- 邮件授权码存 DSH credentials（`dazongguan.mail.pass`）。

### 测试
- `node test/smoke.mjs`：10 项。
- `node test/engine.mjs`：9 项（闸门、权限、确认流、A0–A4、审计）。
- `node test/sync.mjs`：同步与鉴权。
- `node test/client-smoke.mjs`：客户端槽位注册。

### 已知限制
- 自动发帖/点赞的社交平台适配尚未实现（需平台登录态）；邮件回复/草稿需配置 SMTP 与授权码后真实测试。
- 知乎热榜 401（需登录）；跨设备同步需用户自建同步端点。
- npm 发布 / GitHub 开源 / dshmarket 上架待账号权限。
- 行为洞察 v2（全部重做）：读 DSH / opencode / Hermes（含子 agent）会话，LLM 总结每个会话在做什么 + 下一步 + 状态；归并成工作项（需要继续推进 / 已完成·可归档），提炼可变化的用户习惯（habits.json），面板「行为洞察」页（进度条、习惯、手动改状态）；首次全量后台逐批跑带进度。
