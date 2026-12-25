import { readFile } from "node:fs/promises"
import {
  QueryError,
  getSessionDetail,
  getTurns,
  listSessions,
  loadSessions,
  parseFilters,
  summarize,
} from "./usage-store.mjs"

const resourceUri = "ui://credit-tracker/dashboard.html"
const pageScript = (await readFile(new URL("./app.js", import.meta.url), "utf8")).replaceAll("</script", "<\\/script")
const html = (await readFile(new URL("./app.html", import.meta.url), "utf8"))
  .replace("/* APP_SCRIPT */", () => pageScript)

const timeProps = {
  since: { type: "string", description: "起始时间（含边界）：本地日期 YYYY-MM-DD 或 ISO 8601 时间。" },
  until: { type: "string", description: "结束时间：YYYY-MM-DD 表示包含当天整天（本地时区）；ISO 8601 时间表示不含该时刻。" },
}
const filterProps = {
  workspace: { type: "string", description: "按会话工作区路径的子串筛选（不区分大小写）。" },
  query: { type: "string", description: "按会话标题、工作区或会话 ID 的子串筛选（不区分大小写）。" },
  ...timeProps,
}

const tools = [
  {
    name: "open_credit_dashboard",
    title: "Credit 消耗",
    description: "打开 Credit 消耗记录看板（独立全屏页面），查看所有对话的 Credit 消耗与调用明细。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
    _meta: {
      ui: { resourceUri, visibility: ["app"] },
      "qoder/ui": { entrypoints: [{ type: "global" }] },
    },
  },
  {
    name: "credit_summary",
    title: "Credit 消耗汇总",
    description: "汇总本机 Qoder 对话消耗的 Credit：总消耗、会话数、调用次数、按模型与工作区的拆分。可按当前对话（scope=current）、会话 ID、工作区或时间范围筛选；since/until 按每条计费记录的时间筛选。",
    inputSchema: {
      type: "object",
      properties: {
        scope: { type: "string", enum: ["all", "current"], description: "all（默认）统计本机全部会话；current 只统计发起本次调用的当前对话。" },
        sessionId: { type: "string", description: "只统计指定会话 ID。" },
        ...filterProps,
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "credit_sessions",
    title: "Credit 会话列表",
    description: "列出本机 Qoder 对话及其 Credit 消耗，可按标题/工作区/会话 ID 搜索、按时间范围与工作区筛选，并按消耗或时间排序。每条返回会话标题、工作区、消耗、调用次数、模型拆分与 sessionId。",
    inputSchema: {
      type: "object",
      properties: {
        ...filterProps,
        sort: { type: "string", enum: ["credits", "recent", "oldest"], description: "credits（默认）按消耗降序；recent 按最近计费时间降序；oldest 按最早计费时间升序。" },
        limit: { type: "integer", minimum: 1, maximum: 200, description: "每页数量，默认 50。" },
        offset: { type: "integer", minimum: 0, description: "偏移量，默认 0。" },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "credit_session_turns",
    title: "Credit 轮次消耗",
    description: "按轮次汇总单个对话的 Credit 消耗：每轮返回用户提示摘要、起止时间、消耗、模型调用与上下文压缩次数、模型拆分。轮次由会话记录顺序推断（每条用户输入开启一轮，其后的调用归属该轮）。",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "会话 ID（可从 credit_sessions 或 credit_summary 返回中获得）。" },
        ...timeProps,
        sort: { type: "string", enum: ["chrono", "recent", "credits"], description: "chrono（默认）按轮次顺序；recent 按该轮最近调用时间降序；credits 按消耗降序。" },
        limit: { type: "integer", minimum: 1, maximum: 500, description: "每页轮次数，默认 100。" },
        offset: { type: "integer", minimum: 0, description: "偏移量，默认 0。" },
      },
      required: ["sessionId"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "credit_session_detail",
    title: "Credit 调用明细",
    description: "查看单个对话的每条计费记录（模型调用与上下文压缩的时间、轮次、模型、Credits、输入/输出/缓存 token），支持时间范围筛选、按轮次过滤、排序与分页。",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "会话 ID（可从 credit_sessions 或 credit_summary 返回中获得）。" },
        ...timeProps,
        turn: { type: "integer", minimum: 0, description: "只看某一轮的记录；0 表示首条用户输入之前的调用。默认返回全部轮次。" },
        order: { type: "string", enum: ["asc", "desc"], description: "asc（默认）按时间正序；desc 按时间倒序（最新在前）。" },
        limit: { type: "integer", minimum: 1, maximum: 2000, description: "每页数量，默认 200。" },
        offset: { type: "integer", minimum: 0, description: "偏移量，默认 0。" },
      },
      required: ["sessionId"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
]

const toolKeys = {
  open_credit_dashboard: [],
  credit_summary: ["scope", "sessionId", "workspace", "query", "since", "until"],
  credit_sessions: ["workspace", "query", "since", "until", "sort", "limit", "offset"],
  credit_session_turns: ["sessionId", "since", "until", "sort", "limit", "offset"],
  credit_session_detail: ["sessionId", "since", "until", "turn", "order", "limit", "offset"],
}

let offersApps = false

const reply = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)

function handle(request) {
  if (!request || request.jsonrpc !== "2.0" || typeof request.method !== "string") {
    reply({ id: null, error: { code: -32600, message: "Invalid request" } })
    return
  }
  if (request.id === undefined) return
  if (typeof request.id !== "string" && typeof request.id !== "number") {
    reply({ id: null, error: { code: -32600, message: "Invalid request identifier" } })
    return
  }
  const { id, method, params = {} } = request
  const fail = (code, message) => reply({ id, error: { code, message } })
  if (!params || typeof params !== "object" || Array.isArray(params)) return fail(-32602, "Parameters must be an object")
  switch (method) {
    case "initialize": {
      const mimeTypes = params.capabilities?.extensions?.["io.modelcontextprotocol/ui"]?.mimeTypes
      offersApps = Array.isArray(mimeTypes) && mimeTypes.includes("text/html;profile=mcp-app")
      return reply({
        id,
        result: {
          protocolVersion: ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"].includes(params.protocolVersion) ? params.protocolVersion : "2025-11-25",
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: "credit-tracker", version: "0.2.0" },
        },
      })
    }
    case "ping":
      return reply({ id, result: {} })
    case "tools/list":
      return reply({ id, result: { tools: offersApps ? tools : tools.filter((tool) => !tool._meta?.["qoder/ui"]?.entrypoints) } })
    case "resources/list":
      return reply({
        id,
        result: { resources: [{ uri: resourceUri, name: "Credit 消耗记录", mimeType: "text/html;profile=mcp-app" }] },
      })
    case "resources/read": {
      if (params.uri !== resourceUri) return fail(-32602, "Resource not found")
      return reply({
        id,
        result: {
          contents: [{
            uri: resourceUri,
            mimeType: "text/html;profile=mcp-app",
            text: html,
            _meta: { "qoder/ui": { availableDisplayModes: ["fullscreen"], preferredDisplayMode: "fullscreen" } },
          }],
        },
      })
    }
    case "tools/call": {
      const args = params.arguments ?? {}
      if (!args || typeof args !== "object" || Array.isArray(args)) return fail(-32602, "Tool arguments must be an object")
      if (!tools.some((tool) => tool.name === params.name)) {
        return reply({ id, result: { isError: true, content: [{ type: "text", text: "Invalid tool name." }] } })
      }
      if (params.name === "open_credit_dashboard" && !offersApps) {
        return reply({ id, result: { isError: true, content: [{ type: "text", text: "当前宿主不支持 MCP Apps 页面。" }] } })
      }
      Promise.resolve(callTool(params.name, args, params._meta)).then(
        (result) => reply({ id, result }),
        (error) => reply({ id, error: { code: -32603, message: String(error?.message ?? error) } }),
      )
      return
    }
    default:
      return fail(-32601, "Method not supported")
  }
}

function ok(payload, text) {
  return { content: [{ type: "text", text }], structuredContent: payload }
}

function toolError(text) {
  return { isError: true, content: [{ type: "text", text }] }
}

function checkKeys(args, allowed) {
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) throw new QueryError(`不支持的参数：${key}`)
  }
}

function stringArg(args, key) {
  const value = args[key]
  if (value === undefined) return undefined
  if (typeof value !== "string") throw new QueryError(`参数 ${key} 必须是字符串。`)
  return value
}

function intArg(args, key, min, max, fallback) {
  const value = args[key]
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value < min || value > max) throw new QueryError(`参数 ${key} 必须是 ${min}–${max} 的整数。`)
  return value
}

function enumArg(args, key, values, fallback) {
  const value = args[key]
  if (value === undefined) return fallback
  if (typeof value !== "string" || !values.includes(value)) throw new QueryError(`参数 ${key} 必须是 ${values.join(" / ")} 之一。`)
  return value
}

function currentSessionId(meta) {
  if (!meta || typeof meta !== "object") return null
  const value = meta["com.qoder/turnContext.sessionId"]
  return typeof value === "string" && value.trim() ? value.trim() : null
}

function filterView(filters, extra = {}) {
  return {
    ...(extra.scope ? { scope: extra.scope } : {}),
    sessionId: filters.sessionId,
    workspace: filters.workspace,
    query: filters.query,
    since: extra.sinceRaw ?? null,
    until: extra.untilRaw ?? null,
  }
}

function normalizeRangeArgs(args) {
  const since = stringArg(args, "since")
  const until = stringArg(args, "until")
  return { since, until, sinceRaw: since?.trim() || null, untilRaw: until?.trim() || null }
}

function runSummary(store, args, meta) {
  checkKeys(args, toolKeys.credit_summary)
  const scope = enumArg(args, "scope", ["all", "current"], "all")
  let sessionId = stringArg(args, "sessionId")
  const workspace = stringArg(args, "workspace")
  const query = stringArg(args, "query")
  const range = normalizeRangeArgs(args)
  if (scope === "current") {
    if (sessionId && sessionId.trim()) throw new QueryError("scope=current 时不能同时指定 sessionId。")
    sessionId = currentSessionId(meta)
    if (!sessionId) throw new QueryError("无法确定当前对话（缺少会话上下文）。请改用 scope=all 或指定 sessionId。")
  }
  const filters = parseFilters({ since: range.since, until: range.until, workspace, query, sessionId })
  const summary = summarize(store, filters)
  const payload = {
    filters: filterView(filters, { scope, sinceRaw: range.sinceRaw, untilRaw: range.untilRaw }),
    projectsDir: store.projectsDir,
    generatedAt: new Date().toISOString(),
    ...summary,
  }
  return { payload, text: summaryText(payload) }
}

function runSessions(store, args) {
  checkKeys(args, toolKeys.credit_sessions)
  const range = normalizeRangeArgs(args)
  const filters = parseFilters({
    since: range.since,
    until: range.until,
    workspace: stringArg(args, "workspace"),
    query: stringArg(args, "query"),
  })
  const sort = enumArg(args, "sort", ["credits", "recent", "oldest"], "credits")
  const limit = intArg(args, "limit", 1, 200, 50)
  const offset = intArg(args, "offset", 0, 1000000, 0)
  const result = listSessions(store, filters, { sort, limit, offset })
  const payload = {
    filters: filterView(filters, { sinceRaw: range.sinceRaw, untilRaw: range.untilRaw }),
    projectsDir: store.projectsDir,
    generatedAt: new Date().toISOString(),
    ...result,
  }
  return { payload, text: sessionsText(payload) }
}

function notFoundMessage(sessionId) {
  return `未找到会话：${sessionId}。可先调用 credit_sessions 查看可用会话。`
}

function runTurns(store, args) {
  checkKeys(args, toolKeys.credit_session_turns)
  const sessionId = stringArg(args, "sessionId")
  if (!sessionId || !sessionId.trim()) throw new QueryError("缺少必填参数 sessionId。")
  const range = normalizeRangeArgs(args)
  const filters = parseFilters({ since: range.since, until: range.until })
  const sort = enumArg(args, "sort", ["chrono", "recent", "credits"], "chrono")
  const limit = intArg(args, "limit", 1, 500, 100)
  const offset = intArg(args, "offset", 0, 1000000, 0)
  const turns = getTurns(store, sessionId.trim(), filters, { sort, limit, offset })
  if (!turns.found) return { notFound: true, message: notFoundMessage(sessionId.trim()) }
  const payload = {
    filters: filterView(filters, { sinceRaw: range.sinceRaw, untilRaw: range.untilRaw }),
    projectsDir: store.projectsDir,
    generatedAt: new Date().toISOString(),
    ...turns,
  }
  return { payload, text: turnsText(payload) }
}

function runDetail(store, args) {
  checkKeys(args, toolKeys.credit_session_detail)
  const sessionId = stringArg(args, "sessionId")
  if (!sessionId || !sessionId.trim()) throw new QueryError("缺少必填参数 sessionId。")
  const range = normalizeRangeArgs(args)
  const filters = parseFilters({ since: range.since, until: range.until })
  const turn = args.turn === undefined ? null : intArg(args, "turn", 0, 1000000, 0)
  const order = enumArg(args, "order", ["asc", "desc"], "asc")
  const limit = intArg(args, "limit", 1, 2000, 200)
  const offset = intArg(args, "offset", 0, 1000000, 0)
  const detail = getSessionDetail(store, sessionId.trim(), filters, { order, limit, offset, turn })
  if (!detail.found) return { notFound: true, message: notFoundMessage(sessionId.trim()) }
  const payload = {
    filters: filterView(filters, { sinceRaw: range.sinceRaw, untilRaw: range.untilRaw }),
    projectsDir: store.projectsDir,
    generatedAt: new Date().toISOString(),
    ...detail,
  }
  return { payload, text: detailText(payload) }
}

async function callTool(name, args, meta) {
  try {
    const store = loadSessions()
    if (name === "open_credit_dashboard") {
      if (Object.keys(args).length !== 0) throw new QueryError("此工具不接受参数。")
      const filters = parseFilters({})
      const summary = summarize(store, filters)
      const list = listSessions(store, filters, { sort: "credits", limit: 200, offset: 0 })
      const payload = {
        generatedAt: new Date().toISOString(),
        projectsDir: store.projectsDir,
        summary,
        sessions: list.sessions,
        total: list.total,
        workspaces: list.workspaces,
      }
      const text = summary.sessionCount === 0
        ? (store.projectsDir === null ? "未找到本机 Qoder 会话记录目录。" : "看板已就绪：暂无 Credit 消耗记录。")
        : `Credit 消耗看板已就绪：共 ${fmtInt(summary.sessionCount)} 个会话，合计 ${fmtCredits(summary.totalCredits)} credits。`
      return ok(payload, text)
    }
    if (name === "credit_summary") {
      const { payload, text } = runSummary(store, args, meta)
      return ok(payload, text)
    }
    if (name === "credit_sessions") {
      const { payload, text } = runSessions(store, args)
      return ok(payload, text)
    }
    const result = name === "credit_session_turns" ? runTurns(store, args) : runDetail(store, args)
    if (result.notFound) return toolError(result.message)
    return ok(result.payload, result.text)
  } catch (error) {
    if (error instanceof QueryError) return toolError(`参数或查询无效：${error.message}`)
    return toolError(`读取会话记录失败：${error?.message ?? error}`)
  }
}

const creditFormat = new Intl.NumberFormat("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const smallFormat = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 3 })
const intFormat = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 0 })

function fmtCredits(value) {
  if (!Number.isFinite(value)) return "0"
  return value !== 0 && Math.abs(value) < 1 ? smallFormat.format(value) : creditFormat.format(value)
}

function fmtInt(value) {
  return intFormat.format(Number.isFinite(value) ? value : 0)
}

function pad(value) {
  return String(value).padStart(2, "0")
}

function fmtTime(iso, withSeconds = false) {
  if (!iso) return "—"
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return "—"
  const base = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
  return withSeconds ? `${base}:${pad(date.getSeconds())}` : base
}

function describeFilters(filters) {
  const parts = []
  const hasRange = Boolean(filters.since || filters.until)
  parts.push(hasRange ? `时间 ${filters.since ?? "最早"} ~ ${filters.until ?? "现在"}` : "全部时间")
  if (filters.workspace) parts.push(`工作区含「${filters.workspace}」`)
  if (filters.query) parts.push(`搜索「${filters.query}」`)
  if (filters.sessionId) parts.push(`会话 ${filters.sessionId}`)
  return parts.join("；")
}

function summaryText(payload) {
  if (payload.projectsDir === null) {
    return "未找到本机 Qoder 会话记录目录（~/.qoder-cn/projects）。请确认使用 Qoder 桌面端并至少完成过一次对话。"
  }
  const head = `Credit 消耗汇总（${describeFilters(payload.filters)}）`
  if (payload.sessionCount === 0) {
    return `${head}\n- ${payload.filters.scope === "current" ? "当前对话还没有计费记录。" : "没有符合条件的计费记录。"}`
  }
  const lines = [
    head,
    `- 总消耗：${fmtCredits(payload.totalCredits)} credits（模型调用 ${fmtInt(payload.callCount)} 次，${fmtCredits(payload.callCredits)} credits；上下文压缩 ${fmtInt(payload.compactCount)} 次，${fmtCredits(payload.compactCredits)} credits）`,
    `- 会话数：${fmtInt(payload.sessionCount)}；对话轮次：${fmtInt(payload.turnCount)}；时间范围：${fmtTime(payload.firstAt)} ~ ${fmtTime(payload.lastAt)}（本地时间）`,
  ]
  if (payload.byModel.length) {
    lines.push(`- 按模型：${payload.byModel.map((model) => `${model.model} ${fmtCredits(model.credits)}（${fmtInt(model.calls)} 次）`).join("、")}`)
  }
  if (payload.byWorkspace.length) {
    const top = payload.byWorkspace.slice(0, 5).map((item) => `${item.workspace} ${fmtCredits(item.credits)}（${fmtInt(item.sessions)} 个会话）`)
    lines.push(`- 按工作区：${top.join("；")}${payload.byWorkspace.length > 5 ? ` 等 ${payload.byWorkspace.length} 个工作区` : ""}`)
  }
  if (payload.filters.scope === "current") lines.push("- 说明：以上为当前对话的消耗。")
  return lines.join("\n")
}

function sessionsText(payload) {
  if (payload.projectsDir === null) {
    return "未找到本机 Qoder 会话记录目录（~/.qoder-cn/projects）。请确认使用 Qoder 桌面端并至少完成过一次对话。"
  }
  if (payload.total === 0) return `未找到符合条件的会话（${describeFilters(payload.filters)}）。`
  const sortLabel = { credits: "按消耗降序", recent: "按最近活动降序", oldest: "按最早活动升序" }[payload.sort]
  const shown = payload.total > payload.sessions.length
    ? `，当前显示 ${payload.sessions.length} 个（offset ${payload.offset}）`
    : ""
  const lines = [`Credit 会话列表（${sortLabel}；${describeFilters(payload.filters)}）：共 ${fmtInt(payload.total)} 个会话${shown}`]
  const maxLines = 20
  payload.sessions.slice(0, maxLines).forEach((session, index) => {
    const bits = [`${fmtCredits(session.credits)} credits`, `${fmtInt(session.turnCount)} 轮`]
    if (session.callCount > 0) bits.push(`${fmtInt(session.callCount)} 次调用`)
    if (session.compactCount > 0) bits.push(`${fmtInt(session.compactCount)} 次压缩`)
    lines.push(`${payload.offset + index + 1}. ${session.title} — ${bits.join("，")} · ${session.workspace} · 最近 ${fmtTime(session.lastAt)} · sessionId=${session.sessionId}`)
  })
  if (payload.sessions.length > maxLines) {
    lines.push(`（其余 ${payload.sessions.length - maxLines} 条见 structuredContent.sessions；可缩小筛选范围或使用 offset 分页）`)
  }
  return lines.join("\n")
}

function turnsText(payload) {
  if (payload.projectsDir === null) {
    return "未找到本机 Qoder 会话记录目录（~/.qoder-cn/projects）。请确认使用 Qoder 桌面端并至少完成过一次对话。"
  }
  const sortLabel = { chrono: "按轮次顺序", recent: "按最近调用时间降序", credits: "按消耗降序" }[payload.sort]
  const lines = [
    `会话「${payload.session.title}」的轮次消耗（${sortLabel}；${describeFilters(payload.filters)}）`,
    `- 共 ${fmtInt(payload.total)} 轮，合计 ${fmtCredits(payload.credits)} credits（模型调用 ${fmtInt(payload.callCount)} 次；上下文压缩 ${fmtInt(payload.compactCount)} 次）`,
    `- 时间范围：${fmtTime(payload.firstAt)} ~ ${fmtTime(payload.lastAt)}（本地时间）`,
  ]
  if (payload.turns.length === 0) {
    lines.push("- 该筛选范围内没有计费记录。")
    return lines.join("\n")
  }
  const maxLines = 20
  for (const turn of payload.turns.slice(0, maxLines)) {
    const bits = [`${fmtCredits(turn.credits)} credits`, `${fmtInt(turn.callCount)} 次调用`]
    if (turn.compactCount > 0) bits.push(`${fmtInt(turn.compactCount)} 次压缩`)
    const label = turn.index === 0 ? "首条用户输入之前" : `${turn.prompt}`
    lines.push(`${turn.index === 0 ? "—" : `第 ${turn.index} 轮`}: ${label} — ${bits.join("，")} · ${fmtTime(turn.firstAt)} ~ ${fmtTime(turn.lastAt)}`)
  }
  if (payload.turns.length > maxLines) lines.push(`（其余 ${payload.turns.length - maxLines} 轮见 structuredContent.turns；可调整 sort 或 limit）`)
  lines.push("提示：调用 credit_session_detail 并传 turn=<轮次> 可查看该轮的逐条计费记录。")
  return lines.join("\n")
}

function detailText(payload) {
  const turnNote = payload.turn === null ? "" : payload.turn === 0 ? "（仅首条用户输入之前的调用）" : `（仅第 ${payload.turn} 轮）`
  const lines = [
    `会话「${payload.session.title}」（sessionId=${payload.session.sessionId}）${turnNote}`,
    `- 工作区：${payload.session.workspace}；时间范围：${fmtTime(payload.firstAt)} ~ ${fmtTime(payload.lastAt)}（本地时间）`,
    `- 合计：${fmtCredits(payload.credits)} credits；模型调用 ${fmtInt(payload.callCount)} 次（${fmtCredits(payload.callCredits)} credits）${payload.compactCount > 0 ? `；上下文压缩 ${fmtInt(payload.compactCount)} 次（${fmtCredits(payload.compactCredits)} credits）` : ""}`,
  ]
  if (payload.models.length) {
    lines.push(`- 模型：${payload.models.map((model) => `${model.model} ${fmtCredits(model.credits)}（${fmtInt(model.calls)} 次）`).join("、")}`)
  }
  if (payload.total === 0) {
    lines.push("- 该筛选范围内没有计费记录。")
    return lines.join("\n")
  }
  lines.push(`计费记录（${payload.order === "desc" ? "最新在前" : "按时间正序"}；本次返回 ${payload.records.length} 条，offset=${payload.offset}，共 ${fmtInt(payload.total)} 条）：`)
  const maxLines = 50
  const showTurn = payload.turn === null && payload.turnCount > 1
  for (const record of payload.records.slice(0, maxLines)) {
    const parts = [
      fmtTime(record.ts, true),
      showTurn ? `第 ${record.turn === 0 ? "—" : record.turn} 轮` : null,
      record.kind === "compact" ? "上下文压缩" : record.model,
      `${fmtCredits(record.credits)} credits`,
    ].filter(Boolean)
    const tokens = []
    if (record.inputTokens > 0) tokens.push(`输入 ${fmtInt(record.inputTokens)}`)
    if (record.outputTokens > 0) tokens.push(`输出 ${fmtInt(record.outputTokens)}`)
    if (record.cacheReadTokens > 0) tokens.push(`缓存读 ${fmtInt(record.cacheReadTokens)}`)
    if (record.cacheCreationTokens > 0) tokens.push(`缓存写 ${fmtInt(record.cacheCreationTokens)}`)
    if (tokens.length) parts.push(tokens.join(" / "))
    lines.push(`- ${parts.join(" · ")}`)
  }
  if (payload.records.length > maxLines) {
    lines.push(`（其余 ${payload.records.length - maxLines} 条仅在 structuredContent.records 中；可调小 limit 或使用 offset 分页）`)
  }
  return lines.join("\n")
}

// stdio carries line-delimited JSON; bound the input buffer and reserve stdout for protocol output.
const maxLineBytes = 256 * 1024
let buffer = Buffer.alloc(0)
process.stdin.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk])
  let end
  while ((end = buffer.indexOf(10)) !== -1) {
    const line = buffer.subarray(0, end)
    buffer = buffer.subarray(end + 1)
    if (line.length > maxLineBytes) {
      process.stderr.write("Request exceeds the server budget\n")
      process.exit(1)
    }
    if (!line.toString("utf8").trim()) continue
    let parsed
    try {
      parsed = JSON.parse(line.toString("utf8"))
    } catch {
      reply({ id: null, error: { code: -32700, message: "Invalid JSON" } })
      continue
    }
    try {
      handle(parsed)
    } catch (error) {
      const id = typeof parsed?.id === "string" || typeof parsed?.id === "number" ? parsed.id : null
      reply({ id, error: { code: -32603, message: String(error?.message ?? error) } })
    }
  }
  if (buffer.length > maxLineBytes) {
    process.stderr.write("Request exceeds the server budget\n")
    process.exit(1)
  }
})
