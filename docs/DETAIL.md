# 大总管 · 功能与使用

大总管（`dsh-dazongguan`）是给 DeepSeek Harness 用的主动管家插件：按事件规则自己醒来，扫来源、判断、提醒或执行。

## 首次使用

安装并启用后打开 **插件 → 大总管**，会先看到引导：

1. 行为分析看多久的会话：全部 / 最近 1 个月 / 2 周 / 1 周
2. 发现之后默认动作：A0 收件箱 / A1 投递会话 / A2 新建会话执行 / A3 通知 / A4 工具动作
3. 兴趣关键词（可选）

完成后进入主面板。

## 面板

- **收件箱**：待处理 / 全部 / 邮件 / 资讯 / 热搜 / 关于你 / 任务 筛选；每条可 确认执行 / 已读 / 忽略 / 完成；可「立即巡检」。
- **事件**：内置 E1–E8 事件规则（可停用）；添加自定义事件（关键词 watch / 社交平台热搜）；查看规则的动作、频率。
- **任务**：任务看板，按 待办 / 进行中 / 等待中 / 待验收 / 已完成 分列；可添加、改状态、删除。
- **设置**：巡检节律、LLM、兴趣与来源（HN / 本地会话 / RSS / 微博 / 知乎 / B站）、邮件（IMAP）、动作与投递（会话、Webhook、L0–L4 授权）。

## 事件规则（Trigger）

每条 Trigger 有：`id, name, kind, params, schedule, action(A0–A4), level(L0–L4), enabled, cooldownMinutes`。

内置：

| ID | 名称 | 触发 |
|---|---|---|
| E1 | 每日晨间巡检 | 每天 09:00 全量巡检 + 摘要 |
| E2 | 心跳巡检 | 每 60 分钟全量巡检 |
| E3 | 重要邮件提醒 | 邮件轮询 |
| E4 | 订阅源新文章 | RSS 轮询 |
| E5 | 行为洞察 | 每 1440 分钟会话洞察 |
| E6 | 会话卡在等确认 | 每 5 分钟检查 DSH 会话 pendingInput |
| E7 | 任务完成/失败 | 每 5 分钟检查大总管新建的任务会话状态 |
| E8 | 自定义 watch 模板 | 用户通过对话/面板创建 |

## 动作（A0–A4）与权限（L0–L4）

- A0 记入收件箱（默认）
- A1 投递到配置的会话（sessionController.prompt）
- A2 新建会话并投递任务
- A3 POST 到配置的通知/IM Webhook
- A4 以任务模板新建会话执行

权限：`levels` 把 L0–L4 映射为 auto / confirm / deny；默认 L0–L2 auto、L3 confirm、L4 deny，全部可在设置里改。处于 confirm 的事件状态为 `awaiting_confirm`，在收件箱点「确认执行」才会执行。

## 社交动作（A4 工具动作）

A4 的 `trigger.params.tool` 可选：

- `mail.reply`：用 DSH 默认模型写回复，经 nodemailer + SMTP 发出（需邮件账号/授权码 + SMTP 主机）
- `mail.draft`：写草稿到 `<数据目录>/drafts/*.md`
- `bilibili.like`：对事件里的 B站视频链接点赞（需在设置页「社交平台登录态」保存 B站 Cookie，含 `bili_jct`）
- `weibo.post`：发一条微博（可用 `trigger.params.text` 模板，支持 `{event}` `{title}` `{url}`；未填则用 LLM 生成；需微博 Cookie 含 `XSRF-TOKEN`）

Cookie 存 DSH credentials（`dazongguan.bilibili.cookie` / `dazongguan.weibo.cookie`），不写 settings.json。这些是平台私有接口，可能随平台改版失效；默认按 L3 逐次确认。

## 数据

`<DSH_HOME>/dazongguan/`：`settings.json`、`triggers.json`、`events.json`、`tasks.json`、`profile.json`、`state.json`、`digests.json`、`audit.jsonl`。

邮件授权码走 DSH credentials 的 `dazongguan.mail.pass`。

## 已知限制（当前版本）

- 社交源目前支持公开的微博热搜 / 知乎热榜 / B站热门；需登录的平台（小红书 / X 等）与自动回复/发帖/点赞、跨设备同步尚未接入（M6–M8）。
- 行为洞察的 LLM 语义总结与确定性统计会一起给出；LLM 关闭时只有统计。
- 通知 Webhook 需要自己提供地址（系统通知/IM 推送的完整接入待 M4 完善）。
