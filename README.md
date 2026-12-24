# 大总管 · dsh-dazongguan

给 DeepSeek Harness（DSH）用的主动管家插件（v4）：先「行为洞察」读懂你在用各个 agent 做什么、有哪些长期习惯，再对每个任务深读资料写出任务档案，然后主动推进——派活、跟进、核实；只在需要你拍板或验收时找你。

## 它做什么

| 能力 | 说明 |
| --- | --- |
| 行为洞察（E5） | 增量扫描 DSH / opencode / Hermes 本地会话（不读原文外传；摘要/习惯调用 DSH 默认 LLM），产出工作项、用户习惯、Agent 分工一览；**状态与下一步以任务看板为准**，洞察只做建议 |
| 任务档案 | 大总管深入调研后写「初衷 / 需求 / 设计 / 变动 / 完成标准 / 出处」；没建档的任务不会当事实汇报或自动推进 |
| 项目进度表 | 任务页按「在跑 / 等你决定 / 已暂停 / 待你验收 / 待办 / 已完成」分类，可展开收起；分类折叠后仍有数量与摘要，展开后有进度/说明、负责 agent、时间节点与档案 |
| 已暂停 | 条件未达（等硬件、等朋友测试结果、等老板指示等）的任务标 `paused` + `resumeWhen`（恢复条件）；暂停期间不进在跑/等你决定，不催、不派活，恢复后再回到正常流程 |
| 新结果必报 | 关注中的任务会话产出新结果（非旧结果换措辞）→ 发消息让大总管在其会话里向你报告；首次运行只建基线，投递失败会保留重试 |
| 心跳巡检（E2） | 每小时唤醒大总管自己判断这一轮做点主动的事；对 doing 超 6 小时无新会话的任务加「⏳ 停滞提醒」要求核实处置（派活/暂停/关闭） |
| 会话/任务巡检（E6/E7/E9） | E6：会话卡在等确认、opencode 失败/未收尾；E7：任务会话完成/失败、DSH 定时任务过期（「即将执行」倒计时预告已预筛，不问 LLM）；E9：任务到期/卡住提醒（窗口+toast） |
| 任务看板工具 | `dazongguan_task`（add/list/update/remove，状态 todo/doing/waiting/review/paused/done，暂停写 `resumeWhen`）；`dazongguan_dossier` 写/读档案；`dazongguan_insight` 查看洞察台账 |
| 派活（agent-mesh） | `dazongguan_dispatch`：`agents` 看分工、忙闲、**任务归口（原 agent + 原会话候选）**与派活规则；`send` 派给 opencode/hermes/dsh（带 `session` 续接原会话）；`status`/`tasks`/`sessions` 查进度与会话（sessions 列表仅 opencode 支持） |
| 用户习惯 | 从会话提炼的长期习惯（分工、流程、身份安排、工作内容），常驻注入「大总管」会话；洞察页按 1/2/3 编号列清每条是什么、类别、依据与置信度 |

## 派活铁律（最高优先）

同一条任务/项目必须**回原负责 agent 的原会话续接**（先 `dazongguan_dispatch action=agents` 看「任务归口」，带 `session` 发送）；**不得因为“是开发类”就改派 opencode 或其他 agent**。只有原会话确实过长/不可用、或老板明确要求换人时才换方式；原会话过长时也留在原 agent：新建会话并在消息里写清任务总结、项目目录、已有文档/进度与验收。只有全新任务才按「用来干什么」选人。

## 安装与开发

```powershell
# 本仓库通过 DSH 插件 manager / profile link 加载（D:\DSH Workspace\dsh-dazongguan）
pnpm install        # 开发依赖：jsdom / react / react-dom（渲染测试）
npm test            # 9 套：smoke / engine / session-flow / insight / watch / sync / client-smoke / mesh / render
```

- 运行环境：DSH 0.3.0-rc.5（`engines.dsh >=0.3.0-rc.1 <0.4.0`）；Node ≥ 22.15；无运行时第三方依赖（仅内置模块 + 宿主服务）。
- 数据：`%DSH_HOME%\dazongguan\`（默认 `C:\Users\<你>\.dsh\dazongguan`）：`settings.json` `triggers.json` `events.json` `tasks.json` `ledger.json` `habits.json` `dossiers.json` `dossiers/*.md` `state.json` `audit.jsonl`；关键数据写盘为原子替换，损坏 JSON 会先留 `.corrupt-<ts>` 备份。
- 会话归属：大总管会话创建/迁移时归入**最常用工作区**（`workspaceRegistry` 会话数最多者；若设置了 `channels.newSessionCwd` 且等于某工作区 path 则用它），不再落到「未分组」。

## 面板

插件管理器 → 大总管：

- **任务**：项目进度表（分类可展开/收起；全部展开/收起；每条含任务、负责、进度/说明、时间节点、档案；暂停显示恢复条件）。
- **行为洞察**：用户习惯编号列表（每条正文 + 类别 + 置信度 + 最近确认 + 依据）；Agent 一览；洞察台账（工作项摘要/建议/下一步）。
- **触发规则 / 运行日志 / 设置**。

## 文档

- 公开说明：本 README、[docs/DETAIL.md](docs/DETAIL.md)、[CHANGELOG.md](CHANGELOG.md)
- 内部需求与实现记录：`D:\DSH Workspace\dsh-dazongguan-internal\`（PRD、需求确认、实现计划；不随包发布）

## 变更记录

- 2026-12-24：文档对齐 v4 现状——删除已下线的邮件/RSS/社交/自定义 watch 描述与依赖；补充行为洞察增量、任务档案、项目进度表、`paused` 暂停态、新结果必报、停滞提醒、派活续接优先与任务归口、工作区归属；测试改为当前 9 套。依据：v3 瘦身与 v4 档案/本轮审计修复后实际代码。
- 2026-12-24（晚）：面板根容器改为最大 72vh + 纵向滚动条，内容多（用户习惯/台账）可上下滚动；用户习惯提炼收紧为长期偏好/分工/流程/身份，禁止任务状态/进展类陈述并有代码过滤器兜底；现有习惯清理为 18 条长期项（退役 4 条任务状态/项目进展）。依据：老板反馈「内容太多没有上下滑动条」「第一条是任务状态不是习惯」。
- 2026-12-24（二轮审计 N35）：修复归并兜底可能产出重复 id（保留旧项登记 id、不相交分组不得复用旧 id/标题、最终按组哈希重分配）；用户习惯过滤改先去否定/条件用法再判任务状态（不误伤「不重做已完成」「等 agent 已完成初稿」）；损坏 JSON 备份按内容哈希只留一份；旧会话轮换也补投积压事件，失败 10 分钟冷却（含 tick 不再每 30s 重试）；新一轮结果每消息最多 5 条、溢出留 pending 下一轮；paused+done 不再双份；newSessionCwd 指向未注册但存在的目录会自动建工作区；空 resultsSeen 当首轮基线；彻底清理邮件/RSS/社交遗留代码、旧设置字段与旧类别标签。依据：二轮全面审计报告，测试改为 smoke 7 项 + engine 10 项 + insight 16 项。
