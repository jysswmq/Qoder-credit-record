# Qoder Credit 消耗记录（credit-tracker）

一个 Qoder 插件：记录并查看每次对话消耗的 Credit。它只读解析本机 Qoder 会话记录，提供全屏看板与对话内查询，可按会话、轮次、时间范围、工作区和模型汇总消耗。

插件标识 `credit-tracker`，显示名 **Credit 消耗记录**，当前版本 0.2.0。

## 效果

![按轮次查看某个对话的消耗](docs/dashboard-turns.png)

![逐条调用记录（暗色主题）](docs/dashboard-calls.png)

> 截图由合成会话数据生成，不含任何真实对话内容。

## 它能做什么

- **全局看板**：左下角 **More → Credit 消耗记录**，展示总消耗、会话数、对话轮次、模型调用次数、上下文压缩消耗与按模型拆分；支持时间范围、工作区、关键词筛选与排序。
- **逐轮下钻**：点击任一对话，默认「按轮次」列出每轮的用户提示摘要、起止时间、消耗与调用次数；点某轮展开该轮的逐条计费记录，可切到「逐条调用」分页浏览整个会话。
- **对话内查询**：直接问 Agent“这个对话消耗了多少 credit”“最近 7 天哪个对话最耗 credit”“这个会话最贵的一轮是哪轮”，或用 `/credit-usage` Skill。

## 下载与安装

最新发布包 **credit-tracker-0.2.0.zip**（35 KB，SHA-256 `8a2b66dfe3e0a1906230d9aca1f432f06002688823b49b2dbf094bfa19e2503d`）：

- Release 资产（推荐）：https://github.com/jysswmq/Qoder-credit-record/releases/latest/download/credit-tracker-0.2.0.zip
- Release 页面：https://github.com/jysswmq/Qoder-credit-record/releases/tag/v0.2.0
- 仓库内副本（备用）：https://github.com/jysswmq/Qoder-credit-record/raw/main/releases/credit-tracker-0.2.0.zip

安装包根目录直接包含 `.qoder-plugin/plugin.json` 与 `.mcp.json`，可被 Qoder 直接识别。

1. 下载上面的 ZIP（或按「自行打包」从源码打包）。
2. 在 Qoder 的 **Extensions** 中导入本地插件 ZIP 并启用。
3. 重载插件或重启 Qoder，使 MCP 服务器与入口生效。

无需 `npm install`、无需构建：MCP 服务器使用 Qoder 内置 Node.js 运行时（`.mcp.json` 中的 `${QODER_NODE_RUNTIME}`），也没有第三方依赖。

### 自行打包

```sh
zip -r ../credit-tracker-0.2.0.zip .qoder-plugin .mcp.json package.json README.md \
  LICENSE server.mjs usage-store.mjs app.html app.js skills test
```

## 组件

| 组件 | 说明 |
| --- | --- |
| MCP Server（`server.mjs`） | stdio 传输，提供只读工具 `credit_summary`、`credit_sessions`、`credit_session_turns`、`credit_session_detail` |
| 入口工具 `open_credit_dashboard` | 仅 App 可见，在 **More** 菜单提供全屏看板入口（`fullscreen` UI 资源） |
| 看板页面（`app.html` + `app.js`） | 自包含 HTML/CSS/JS，服务端内联脚本，无 CDN、无外部请求 |
| Skill `credit-usage` | 指导 Agent 选择工具、换算时间参数并输出中文消耗报告 |

未包含 hooks、commands、子代理与外部账号集成。

## 数据来源与统计口径

- 读取本机 Qoder 会话记录：`<配置目录>/projects/<项目>/<会话ID>.jsonl`。配置目录按 `QODERCN_CONFIG_DIR` → `QODER_CONFIG_DIR` → `~/.qoder-cn` → `~/.qoder` 顺序解析。
- 计费记录取 assistant 消息的 `message.usage.credits`（按 `request_id` 去重，忽略 `billable: false`），以及上下文压缩边界的 `compactUsage.credits`；同时记录模型、时间戳与 token 数。
- 会话标题优先取 `custom-title`，否则取首条用户消息（最多 80 字符）；工作区取 `workspace-directories` 记录。
- 轮次由记录顺序推断：每条真实用户输入开启一轮，其后的模型调用与上下文压缩归属该轮，首条输入之前记为第 0 轮。子代理、并行任务或 fork/重发的调用会被归到所在轮次，因此轮次边界是近似值，但每轮消耗之和恒等于会话总消耗。
- 时间参数：`since` 含边界；`until` 为 `YYYY-MM-DD` 时包含当天整天，为 ISO 8601 时间时不含该时刻；仅日期按本机本地时区解释。筛选按每条计费记录自身的时间进行。
- 历史会话与之后的新会话都会被纳入；按文件修改时间与大小缓存，只重新解析有变化的会话文件。

## 对话内查询示例

| 提问 | 用到的工具 |
| --- | --- |
| 这个对话花了多少 credit | `credit_summary` + `scope: "current"` |
| 最近 7 天哪个对话最耗 credit | `credit_sessions`（`since` + `sort: "credits"`） |
| 这个会话最贵的一轮是哪轮 | `credit_session_turns`（`sort: "credits"`） |
| 第 3 轮里每条调用分别多少 | `credit_session_detail`（`turn: 3`） |

## 开发与校验

```sh
npm run check
```

依次做 `server.mjs`、`usage-store.mjs`、`app.js` 语法检查，再运行两组单元测试（Node.js 22+）：

- `test/usage-store.test.mjs`：会话解析与标题清洗、轮次归属与按轮聚合、时间边界、排序/搜索/分页、缓存失效、配置目录解析。
- `test/server.test.mjs`：MCP Apps 宿主与普通连接的工具体系、看板快照、轮次工具与 `turn` 过滤、`scope=current` 依赖宿主会话上下文、参数与资源错误。

单独跑服务器（stdio，不会输出页面地址）：`npm start`。

## 隐私与安全

- 全程只读本机会话记录，不写入、不删除、不移动任何 Qoder 文件；不发起网络请求，不含凭据或账号绑定。
- 看板页面运行在宿主沙箱中，无法直接访问文件系统；所有数据经服务端只读工具返回，会话标题等文本一律以纯文本渲染。

## 限制

- 只统计本机 Qoder 本地会话记录，不含云端或其他设备数据；尚未写入记录的进行中调用暂不计入。
- 轮次边界为顺序推断的近似值（见上文口径说明）。
- 不提供导出功能；如需原始数据可在看板中逐轮/逐条查看。

## 许可

MIT License，详见 [LICENSE](LICENSE)。
