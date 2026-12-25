---
name: credit-usage
description: 查询本机 Qoder 对话消耗的 Credit，按会话、轮次、时间范围、工作区或模型汇总与排名，并输出中文消耗报告。当用户询问“花了多少 credit”“哪个对话/哪一轮最耗 credit”“这个对话/今天/这个月消耗了多少”等问题时使用。
---

# Credit 消耗查询

## 数据与工具

数据来自本机 Qoder 会话记录中每条模型调用的 `usage.credits` 与上下文压缩的 `compactUsage.credits`。只读，不访问网络，不修改任何文件。使用 credit-tracker MCP 服务器的只读工具：

- `credit_summary`：汇总总消耗、会话数、对话轮次、调用次数、按模型与工作区拆分。用户问“当前这个对话消耗多少”时传 `{"scope": "current"}`；按时间段问时传 `since`/`until`。
- `credit_sessions`：列出各对话的消耗，支持 `query`（标题/工作区/会话 ID 搜索）、`workspace`、`since`/`until`、`sort`（`credits`/`recent`/`oldest`）、`limit`/`offset`。
- `credit_session_turns`：按轮次汇总单个对话，每轮返回用户提示摘要、起止时间、消耗、调用与压缩次数、模型拆分；参数 `sessionId` 必填，`sort` 可用 `chrono`/`recent`/`credits`。
- `credit_session_detail`：查看逐条计费记录，必填 `sessionId`；传 `turn=<轮次>` 只看该轮（`turn: 0` 为首条用户输入之前的调用），不传则看整个会话。

## 轮次口径

轮次由会话记录顺序推断：每条真实用户输入开启一轮，其后的模型调用与上下文压缩归属该轮。子代理、并行任务或 fork/重发的调用会被归到所在轮次，因此轮次边界是近似值，但每轮消耗之和恒等于会话总消耗。

## 时间参数规则

- `since` 含边界；`until` 为日期 `YYYY-MM-DD` 时包含当天整天，为具体 ISO 时间时不含该时刻。
- 仅日期按本机本地时区解释。把“今天/昨天/最近 7 天/本月”换算为对应的日期区间再传入。

## 回答流程

1. 确定范围：当前对话用 `credit_summary` + `scope: "current"`；全部或某时间段用 `scope: "all"` 加时间过滤；特定项目传 `workspace` 片段，或先调 `credit_sessions` 定位会话。
2. 先调 `credit_summary` 拿总览；要排名或对比调 `credit_sessions`；问“哪一轮最贵/这轮花了多少”调 `credit_session_turns`（找最贵一轮用 `sort: "credits"`）；要看某轮的逐条调用再调 `credit_session_detail` 并带 `turn`。
3. 用中文简洁回答：总消耗（credits）、会话数、轮次、调用次数、时间范围；相关时补充按模型拆分与消耗最高的 3–5 个会话或轮次（提示摘要 + credits + 调用次数）。直接引用工具返回的数字，不要自行估算或编造。
4. 工具返回 `isError` 时，按错误信息修正参数（如日期格式）后重试一次；仍失败则说明原因。若工具不可用，提示用户检查“Credit 消耗记录”插件的 MCP 服务器是否已连接。
5. 需要可视化浏览或逐轮展开时，提示用户在左下角 **More → Credit 消耗记录** 打开看板，在对话行选择“按轮次 / 逐条调用”。

## 边界

- 只统计本机 Qoder 本地会话记录，不包含云端或其他设备的数据；进行中的调用在写入记录前可能尚未计入。
- 不要修改、删除或移动 Qoder 会话记录目录中的任何文件。
