# 大总管（dsh-dazongguan）

一个给 DeepSeek Harness 用的「贾维斯式」主动管家：它自己醒来，看邮件、刷帖子、读会话、盯任务，判断值不值得说；该提醒的提醒、该做的做，并守住分寸和边界。

> 状态：v0.2.0 开发中（实现计划 M0–M9）。
> 需求与边界文档（PRD、实现计划、验收清单、发布清单）是内部文档，保存在本地 `dsh-dazongguan-internal/`，不随公开仓库发布。

## 它做什么

| 能力 | 说明 |
|---|---|
| 事件引擎 | Trigger（事件规则）→ 来源 → 判定闸门 → 动作 → 审计；常驻调度，默认每 60 分钟巡检 |
| 默认事件 E1–E8 | 晨间巡检、心跳巡检、重要邮件、订阅源新文章、行为洞察（工作台账 + 用户习惯）、会话卡在等确认、任务完成/失败、自定义 watch |
| 来源 | 邮件（IMAP，读取程度可配：邮件头/正文）、RSS/Atom、Hacker News、本地 DSH 会话、微博热搜、知乎热榜（需 `zhihu-cli` 已登录，Cookie 在 `~/.zhihu-cli/config.json`）、B站热门、X 时间线（需 `xreach-cli` 已登录，`~/.config/xfetch/session.json`） |
| LLM | 用 DSH 默认模型：判断值不值得说、行为洞察（会话摘要 + 工作项归并 + 用户习惯提炼）；预算默认无限、可配 |
| 动作 A0–A4 | 收件箱 / 投递会话 / 新建会话执行 / 通知 Webhook / 工具动作 |
| 权限 L0–L4 | 默认 L0–L2 自动、L3 逐次确认、L4 禁止；所有级别可在设置里调整 |
| 任务看板 | 任务总账（待办/进行中/等待中/待验收/已完成） |
| 面板 | 插件 → 大总管：收件箱、事件规则、任务、设置；首次使用引导（分析范围、默认动作、兴趣） |
| 邮件回复 / 草稿（M7） | A4 工具动作：`mail.reply` 用 LLM 写回复并通过 SMTP 发出；`mail.draft` 生成草稿到 `drafts/` |
| 跨设备同步 / 多用户（M8） | 自建同步端点 `scripts/sync-server.mjs`（每用户 token）；同步用户创建的事件、任务、画像 |
| 社交动作（M7） | A4 工具动作 `bilibili.like`（B站点赞）、`weibo.post`（微博发帖），使用 DSH credentials 里的平台 Cookie；默认需确认 |
| 跨 agent 任务巡检（M5） | 读 opencode 会话库（`opencode.db`，只读）提示失败/未收尾会话；读 DSH 定时任务存储提示即将执行/过期任务 |
| 通知（M4） | A3：Webhook（notifyWebhook / imWebhook）+ Windows toast（`channels.windowsToast`，默认开） |
| 桌面入口 | 左侧面板栏（与插件市场 / 自动化任务 / 代码评审同一排）新增「大总管」入口；原插件配置页保留 |
| 会话通知 | 首次使用自动新建长期会话「大总管」；之后巡检 / 事件按批合并成一条调度上下文（`source.kind=schedule`，不冒充用户消息）投递到该会话，由会话里的「大总管」向你汇报并询问怎么处理；收件箱仍留档 |

## 安装

在 DSH 的「插件」页添加 `dsh-dazongguan`，或：

```
dsh plugin --profile desktop add dsh-dazongguan
```

本地目录安装用 `plugin_manager install_bundle`，目标为本目录绝对路径。首次安装后按面板引导完成设置。

首次使用完成后，大总管会自动新建一个名为「大总管」的会话，之后每次巡检（邮件 / 订阅 / 热榜 / 任务等）发现值得说的事，都会在这个会话里列出并问你想怎么处理。

> 本地 `link:` 安装时 pnpm 不会安装本包的依赖；请在插件目录执行 `npm install --omit=dev`（安装 imapflow、nodemailer）。npm 发布安装则自动处理。

## 数据与隐私

- 数据目录：`<DSH_HOME>/dazongguan/`（默认 `~/.dsh/dazongguan/`）：settings / triggers / events / tasks / profile / state / digests / ledger / habits / audit。
- 邮件授权码存 DSH credentials（`dazongguan.mail.pass`），不写进 settings.json。
- 数据只存本机；LLM 分析会把相关摘要发给当前 DSH 默认模型（可在设置里关闭 LLM 或设预算）。
- 行为洞察读三个 agent 的本地会话（含子 agent 会话）：DSH（`~/.dsh/sessions` zstd JSONL）、opencode（`~/.local/share/opencode/opencode.db`）、Hermes（`%LOCALAPPDATA%/hermes/state.db`），以及身份定义（opencode `.opencode/agents/*.md`、DSH preset、Hermes profile/SOUL.md）；范围由「分析范围」设置决定。每个会话用 LLM 总结「在做什么工作 / 产出 / 状态（继续推进|已完成）/ 下一步」，同一件事的多个会话归并成一个工作项，并提炼「用户习惯」（agent/子 agent 分工、身份安排、工作流程；会随行为变化更新）。台账存 `ledger.json`，习惯存 `habits.json`，面板「行为洞察」页（进度条 / 用户习惯 / 需要继续推进 / 已完成·可归档 / 手动改状态）。首次全量是后台任务逐批跑、带进度条。

## 给 Agent 的工具

`dazongguan_status` / `dazongguan_run` / `dazongguan_inbox` / `dazongguan_ack` / `dazongguan_confirm` / `dazongguan_watch` / `dazongguan_task` / `dazongguan_prefs`

## 开发

```powershell
npm install
npm test
```

`npm test` 会跑：smoke（设置/解析/洞察）、engine（闸门/权限/确认/动作）、session-flow（会话投递）、insight（行为洞察）、watch（真实源 watch）、social（社交动作 mock）、sync（同步端点）、client-smoke（槽位注册）、render（jsdom 面板渲染）。

旧 v0.1.0 原型源码归档在 `archive/dsh-proactive-assistant-v0.1.0.zip`。

## 变更记录

- 2026-12-22：M0 改名与骨架：包名 `dsh-dazongguan`、中文名「大总管」；新增事件引擎（Trigger/Event/Action/审计）、默认事件 E1–E8、LLM 判断、社交热搜来源、任务看板、首次使用引导；旧 v0.1.0 原型归档。依据：PRD Q1–Q32 + 实现计划 M0–M1。
- 2026-12-22：M7/M8 首轮：A4 工具动作 `mail.reply` / `mail.draft`（nodemailer SMTP + LLM 草稿）；`lib/sync.js` + `scripts/sync-server.mjs`（每用户 token，跨设备同步任务/自定义事件/画像）；本地 link 安装需先 `npm install`。依据：PRD Q28 全做 + 实现计划 M7/M8。
- 2026-12-22：第 2 轮：`lib/social-actions.js`（bilibili.like / weibo.post）；`test/watch.mjs`、`test/social.mjs`；设置页社交 Cookie 卡片；本地 git 仓库首次提交。依据：实现计划 M6/M7/M9。
- 2026-12-22：第 3 轮：`scanOpencodeSessions()` 接入 E6（opencode 失败/未收尾会话，node:sqlite 只读）。依据：实现计划 M5 跨 agent。
- 2026-12-22：第 5 轮：A3 加 Windows toast（`lib/notify.js`）；watch 默认动作用 defaultAction。依据：实现计划 M4 通知补齐。
