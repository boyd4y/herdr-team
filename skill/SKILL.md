---
name: herdr-team
description: 仅在 Herdr 托管终端环境中激活（需存在非空 HC_TERMINAL_ID 或 HERDR_ENV=1）；不在 Herdr 环境中时不要激活，也不要仅因需要分工、派活或复盘就加载。用项目根 TEAM.md 的团队约定、agents.json 的 agent 预设及 .herdr/ 的角色卡、任务卡驱动 Herdr agent 团队。适用于初始化团队、维护需求与缺陷、按角色和依赖派活、通过任务卡交接，以及复盘本地开发工作。
---

# Herdr Team

## 前置环境检查

执行任何团队操作前，先确认当前会话处于 Herdr 托管终端环境中（Herdr Desktop/Core 会注入 `HC_TERMINAL_ID`，旧版 Herdr TUI 会注入 `HERDR_ENV=1`）：

```bash
test -n "${HC_TERMINAL_ID:-}" || test "${HERDR_ENV:-}" = 1
```

检查不通过时，说明当前不在 Herdr 环境中并立即停止使用本 Skill：不要继续加载 `references/`、读写 `TEAM.md` / `.herdr/`，也不要尝试从外部控制 Herdr 或调用 `herdr-team`。

项目根 `TEAM.md` 保存角色的中文工作步骤，`agents.json` 保存可共享的 agent 预设；`.herdr/` 保存本地角色、任务与运行状态，Herdr 承载会话。
通过统一的 `herdr-team` CLI 执行团队操作；运行环境识别、项目与会话绑定由 CLI 负责。CLI 无法确认归属或不支持当前操作时，保留现场并处理其返回的问题，不自行切换运行后端或绕过 CLI。
首次在会话中处理某团队的工作时，确认项目根，加载本 Skill、适用的 AGENTS.md 和主检出的 TEAM.md。后续派活、交棒和退回修改直接复用会话已有规则。新会话、切换项目、收到更新提示（例如 TEAM.md 修订标记变化），或上下文缺失时，只补读缺失或有变动的内容。会话保留上下文的恢复也适用。
CLI 从项目目录或 Git worktree 自动定位。归属有歧义时用 `--root`，或用 `--project` 选择 `herdr-team project list` 里的项目 ID。
TEAM.md 不存在时，先按 [setup：团队约定](references/setup.md#团队约定-teammd) 初始化，再继续当前工作；
每次创建或重建都按该节检查旧 identity/workflow，并提示迁移与清理选择。
不要在子目录或任务 worktree 另建一份，也不从父目录其他仓库借用约定。不假设仓库名、角色或 harness。

## 职责边界

- Skill 决定流程、角色分工、任务拆分、验收范围及下一步；TEAM.md 只写各角色做什么；交棒、协作、任务流转与收尾由 Skill 统一指导。
- CLI 标准化输入输出、保存任务/delivery 并执行明确操作，负责引用校验、去重、SHA 一致性和并发锁。
- 任务元数据和历史由 CLI 写；不要手算 ID、手改任务卡或绕过队列发消息。
- 任务已有 role/handoff 是执行依据；CLI 不解释旧 workflow 快照；活动旧格式应由 lead 明确处理，历史记录保留。

## Skill 工作入口

按当前动作查阅尚未加载的参考章节。普通接棒从[收到任务](references/handoff.md#收到任务)开始，建卡查[卡片描述](references/handoff.md#卡片描述)。这些入口是工作指引。

| 入口 | 用途 | 参考 |
| --- | --- | --- |
| setup（onboard） | 初始化、调整角色与本地配置、发现 Feature 开发服务、按用户要求更新共享工具 | [setup.md](references/setup.md) |
| handoff | Inbox、建卡、派活、交棒、验收与恢复 | [handoff.md](references/handoff.md) |
| delivery | PR、合并与收尾 | [delivery.md](references/delivery.md) |
| agents | 选择或维护完整 agent 配置预设 | [agents.md](references/agents.md) |
| feedback | 回顾指定时间的执行，分析耗时、重复与职责交叉，生成报告、上游 issue 草稿和仓库改进建议 | [feedback.md](references/feedback.md) |

例如：“使用 herdr-team skill 的 feedback，复盘最近 7 天”。用户询问有哪些入口时列出上表。
用户要求升级 CLI 或 Skill 时，读 [setup：更新共享工具](references/setup.md#更新共享-skill-与-cli)。
文件布局、字段和约束按需查 [herdr-format.md](references/herdr-format.md)，不作为额外执行模式。

已有授权和偏好直接复用，只问缺失信息。普通任务用简短摘要交棒，验证相关改动和风险，避免每棒重复全量测试或额外生成报告。

任务号和角色名只在当前项目有效。在 worktree 或其他目录操作时，使用派活消息提供的绝对 `--root`；不凭侧栏名称猜 pane 或项目。
`lead` 始终只有一个常驻会话。优先在同一张关联需求或缺陷的任务卡上完成实施、自测和交付，跨角色协作按[拆分与分配](references/handoff.md#拆分与分配)处理。

## 常用命令

下表覆盖日常工作，直接使用，无需先查 `--help`。只在表里没有的操作或参数报错时，才查 `herdr-team <command> --help`。所有命令都支持 `--root DIR`、`--project ID` 和 `--json`。

| 动作 | 命令 |
| --- | --- |
| 看团队与项目 | `team status`、`project list`、`role list`、`iteration list` |
| 需求/缺陷 | `issue list [--all]`、`issue show ID`、`issue create "标题" [--type defect] [--iteration V] --body-file - [--acceptance T]`、`issue update ID [--iteration V] [--body-file -]`、`issue link ISSUE TASK`、`issue accept ID` |
| 建卡与派活 | `task create "标题" --role R [--requirement ID] [--handoff A,B] [--feature F --iteration V] --body-file -`、`task update ID [...] [--body-file -] [--force]`、`task dispatch ID` |
| 查任务 | `task list [--all]`、`task show ID`、`task retry ID` |
| 交棒 | `task handoff ID --summary T [--commit [SHA] | --accept [SHA] | --reject]` |
| 外部邮件 | `inbox list`、`inbox read MAIL_ID`、`inbox ack MAIL_ID` |
| 归档 | `iteration archive V`、`issue archive ID... \| --completed`、`task archive ID... \| --completed` |

`--body-file -` 从 stdin 读正文，用 heredoc 传入，不另建临时文件；中文标题会自动生成 slug。
CLI 拒绝操作时，按报错提示处理或告诉用户，不改用 herdr skill、Computer Use 或 Herdr Desktop 界面绕过。

回复用户时先给结论，用大白话说明具体存在哪、谁调用谁，少用抽象术语；不要在每次回答前先说“我会……”。
