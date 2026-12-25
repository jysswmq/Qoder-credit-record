// Page message boundary: accept messages only from the parent container; enable actions according to host capabilities after initialization.
const $ = (selector) => document.querySelector(selector)
const statusEl = $("#status")
const refreshBtn = $("#refresh")
const rangeSel = $("#range")
const workspaceSel = $("#workspace")
const queryInput = $("#query")
const sortSel = $("#sort")
const sessionsEl = $("#sessions")
const emptyEl = $("#empty")
const listCountEl = $("#list-count")
const modelsPanel = $("#models-panel")
const modelsList = $("#models-list")
const totalEl = $("#total-credits")
const sessionCountEl = $("#session-count")
const turnCountEl = $("#turn-count")
const callCountEl = $("#call-count")
const compactEl = $("#compact-credits")
const periodEl = $("#period")

const state = {
  ready: false,
  closed: false,
  busy: false,
  pending: new Map(),
  sequence: 0,
  refreshSeq: 0,
  summary: null,
  sessions: [],
  total: 0,
  workspaces: [],
  projectsDir: undefined,
  expanded: null,
  detail: null,
  detailEl: null,
}
let context = {}
let searchTimer = 0

const creditFormat = new Intl.NumberFormat("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const smallFormat = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 3 })
const intFormat = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 0 })
const fmtCredits = (value) => {
  if (!Number.isFinite(value)) return "—"
  return value !== 0 && Math.abs(value) < 1 ? smallFormat.format(value) : creditFormat.format(value)
}
const fmtRecordCredits = (value) => (Number.isFinite(value) ? smallFormat.format(value) : "—")
const fmtInt = (value) => (Number.isFinite(value) ? intFormat.format(value) : "—")
const pad = (value) => String(value).padStart(2, "0")

function fmtTime(iso, withSeconds = false) {
  if (!iso) return "—"
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return "—"
  const base = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
  return withSeconds ? `${base}:${pad(date.getSeconds())}` : base
}

function clock() {
  const date = new Date()
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

const send = (message) => window.parent.postMessage({ jsonrpc: "2.0", ...message }, "*")

function report(text, error = false) {
  statusEl.textContent = text
  statusEl.dataset.error = String(error)
}

function controls() {
  const locked = state.closed || !state.ready
  refreshBtn.disabled = locked || state.busy
  rangeSel.disabled = locked
  workspaceSel.disabled = locked
  sortSel.disabled = locked
  queryInput.disabled = locked
}

function request(method, params, timeoutMs = 30000) {
  if (state.closed || state.pending.size >= 8) return Promise.reject(new Error("应用不可用，请重新打开。"))
  const id = `credit-${++state.sequence}`
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      state.pending.delete(id)
      reject(new Error("读取超时，结果未确认，请点击刷新重试。"))
    }, timeoutMs)
    state.pending.set(id, { resolve, reject, timer })
    try {
      send({ id, method, params })
    } catch {
      clearTimeout(timer)
      state.pending.delete(id)
      reject(new Error("无法连接到宿主，请重新打开应用。"))
    }
  })
}

async function callTool(name, args) {
  const result = await request("tools/call", { name, arguments: args })
  if (result?.isError) {
    const text = Array.isArray(result.content) ? result.content.find((item) => item.type === "text")?.text : null
    throw new Error(text || "读取会话记录失败。")
  }
  return result?.structuredContent
}

function currentFilters() {
  const filters = {}
  const range = rangeSel.value
  if (range !== "all") {
    const now = new Date()
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate())
    if (range === "7d") start.setDate(start.getDate() - 6)
    if (range === "30d") start.setDate(start.getDate() - 29)
    filters.since = start.toISOString()
  }
  if (workspaceSel.value) filters.workspace = workspaceSel.value
  const query = queryInput.value.trim()
  if (query) filters.query = query
  return filters
}

function filterKey() {
  return JSON.stringify([rangeSel.value, workspaceSel.value, queryInput.value.trim()])
}

function resetDetail() {
  state.expanded = null
  state.detail = null
  state.detailEl = null
}

function applyHostContext(value) {
  context = { ...context, ...value }
  if (["light", "dark"].includes(context.theme)) document.documentElement.dataset.theme = context.theme
}

function applySnapshot(payload) {
  if (payload?.isError) {
    const text = Array.isArray(payload.content) ? payload.content.find((item) => item.type === "text")?.text : null
    throw new Error(text || "无法读取会话记录。")
  }
  const data = payload?.structuredContent
  if (!data || !data.summary || !Array.isArray(data.sessions)) throw new Error("无法读取会话记录，请重新打开应用。")
  state.summary = data.summary
  state.sessions = data.sessions
  state.total = Number.isInteger(data.total) ? data.total : data.sessions.length
  state.workspaces = Array.isArray(data.workspaces) ? data.workspaces : []
  state.projectsDir = data.projectsDir ?? null
  resetDetail()
  renderSummary()
  renderWorkspaces()
  renderSessions()
}

async function refresh() {
  if (state.closed || !state.ready) return
  const seq = ++state.refreshSeq
  state.busy = true
  controls()
  report(state.summary ? "正在同步…" : "正在读取会话记录…")
  try {
    const filters = currentFilters()
    const [summary, list] = await Promise.all([
      callTool("credit_summary", filters),
      callTool("credit_sessions", { ...filters, sort: sortSel.value, limit: 200, offset: 0 }),
    ])
    if (state.closed || seq !== state.refreshSeq) return
    state.summary = summary
    state.sessions = Array.isArray(list.sessions) ? list.sessions : []
    state.total = Number.isInteger(list.total) ? list.total : state.sessions.length
    state.workspaces = Array.isArray(list.workspaces) ? list.workspaces : []
    state.projectsDir = summary.projectsDir ?? null
    renderSummary()
    renderWorkspaces()
    if (state.detail && state.detail.key !== filterKey()) resetDetail()
    renderSessions()
    report(`已同步 · ${clock()}`)
  } catch (error) {
    if (!state.closed && seq === state.refreshSeq) report(error.message, true)
  } finally {
    if (!state.closed && seq === state.refreshSeq) {
      state.busy = false
      controls()
    }
  }
}

function renderSummary() {
  const summary = state.summary
  if (!summary) return
  totalEl.textContent = fmtCredits(summary.totalCredits)
  sessionCountEl.textContent = fmtInt(summary.sessionCount)
  turnCountEl.textContent = fmtInt(summary.turnCount)
  callCountEl.textContent = fmtInt(summary.callCount)
  compactEl.textContent = fmtCredits(summary.compactCredits)
  periodEl.textContent = summary.firstAt && summary.lastAt
    ? `统计范围：${fmtTime(summary.firstAt)} ~ ${fmtTime(summary.lastAt)}（本地时间）`
    : "统计范围：暂无计费记录"
  const chips = []
  for (const model of summary.byModel || []) {
    const li = el("li", "chip")
    li.append(el("strong", "", model.model), el("span", "muted", ` ${fmtCredits(model.credits)} credits · ${fmtInt(model.calls)} 次`))
    chips.push(li)
  }
  if (summary.compactCount > 0) {
    const li = el("li", "chip")
    li.append(el("strong", "", "上下文压缩"), el("span", "muted", ` ${fmtCredits(summary.compactCredits)} credits · ${fmtInt(summary.compactCount)} 次`))
    chips.push(li)
  }
  modelsList.replaceChildren(...chips)
  modelsPanel.hidden = chips.length === 0
}

function renderWorkspaces() {
  const current = workspaceSel.value
  const options = [new Option("全部工作区", "")]
  for (const item of state.workspaces || []) {
    options.push(new Option(`${item.workspace}（${fmtInt(item.sessions)}）`, item.workspace))
  }
  workspaceSel.replaceChildren(...options)
  workspaceSel.value = (state.workspaces || []).some((item) => item.workspace === current) ? current : ""
}

function renderSessions() {
  if (state.expanded && !state.sessions.some((row) => row.sessionId === state.expanded)) resetDetail()
  const rows = state.sessions
  const filtersActive = rangeSel.value !== "all" || Boolean(workspaceSel.value) || Boolean(queryInput.value.trim())
  sessionsEl.replaceChildren()
  listCountEl.textContent = state.summary
    ? `共 ${fmtInt(state.total)} 个会话${state.total > rows.length ? `（显示前 ${rows.length} 个）` : ""}`
    : ""
  const isEmpty = rows.length === 0
  sessionsEl.hidden = isEmpty
  emptyEl.hidden = !isEmpty
  if (isEmpty) {
    state.detailEl = null
    if (state.projectsDir === null) emptyEl.textContent = "未找到本机 Qoder 会话记录目录，请确认在 Qoder 桌面端完成过对话后再刷新。"
    else if (!filtersActive) emptyEl.textContent = "暂无 Credit 消耗记录。"
    else emptyEl.textContent = "没有符合筛选条件的会话，请调整时间范围、工作区或搜索内容。"
    return
  }
  rows.forEach((row, index) => {
    const expanded = state.expanded === row.sessionId
    const item = el("li", `session${expanded ? " open" : ""}`)
    const head = el("button", "session-head")
    head.type = "button"
    head.setAttribute("aria-expanded", String(expanded))
    const bodyId = `session-detail-${index}`
    head.setAttribute("aria-controls", bodyId)
    const main = el("span", "session-main")
    main.append(el("span", "session-title", row.title))
    const workspace = el("span", "session-sub ellipsis", row.workspace)
    workspace.title = row.workspace
    main.append(workspace)
    const metaParts = [`最近活动 ${fmtTime(row.lastAt)}`]
    if (row.turnCount > 0) metaParts.push(`${fmtInt(row.turnCount)} 轮`)
    if (row.callCount > 0) metaParts.push(`${fmtInt(row.callCount)} 次调用`)
    if (row.compactCount > 0) metaParts.push(`${fmtInt(row.compactCount)} 次压缩`)
    main.append(el("span", "session-meta", metaParts.join(" · ")))
    const creditBox = el("span", "session-credit")
    creditBox.append(el("strong", "", fmtCredits(row.credits)), el("small", "", "credits"))
    const chevron = el("span", "chevron", "▸")
    chevron.setAttribute("aria-hidden", "true")
    head.append(main, creditBox, chevron)
    head.addEventListener("click", () => toggleSession(row))
    item.append(head)
    if (expanded) {
      const body = el("div", "session-body")
      body.id = bodyId
      state.detailEl = body
      item.append(body)
      renderDetailBody(body)
    }
    sessionsEl.append(item)
  })
  if (!state.expanded) state.detailEl = null
}

function renderDetailBody(container) {
  const detail = state.detail
  container.replaceChildren()
  if (!detail) return
  const tabs = el("div", "tabs")
  for (const [mode, label] of [["turns", "按轮次"], ["calls", "逐条调用"]]) {
    const tab = el("button", `tab${detail.mode === mode ? " active" : ""}`, label)
    tab.type = "button"
    tab.setAttribute("aria-pressed", String(detail.mode === mode))
    tab.addEventListener("click", () => switchMode(mode))
    tabs.append(tab)
  }
  container.append(tabs)
  const panel = el("div", "tab-panel")
  container.append(panel)
  if (detail.mode === "turns") renderTurnsPanel(panel)
  else renderCallsPanel(panel)
}

function paintDetail() {
  if (state.detailEl) renderDetailBody(state.detailEl)
}

function modelChips(models, compactCount, compactCredits) {
  const chips = el("ul", "chips")
  for (const model of models || []) {
    const li = el("li", "chip")
    li.append(el("strong", "", model.model), el("span", "muted", ` ${fmtCredits(model.credits)} credits · ${fmtInt(model.calls)} 次`))
    chips.append(li)
  }
  if (compactCount > 0) {
    const li = el("li", "chip")
    li.append(el("strong", "", "上下文压缩"), el("span", "muted", ` ${fmtCredits(compactCredits)} credits · ${fmtInt(compactCount)} 次`))
    chips.append(li)
  }
  return chips.children.length > 0 ? chips : null
}

function renderRecordList(container, records) {
  const list = el("ol", "records")
  for (const record of records) {
    const li = el("li", "record")
    const top = el("div", "record-top")
    top.append(el("span", "rec-time", fmtTime(record.ts, true)))
    if (record.kind === "compact") top.append(el("span", "rec-badge", "上下文压缩"))
    else top.append(el("span", "rec-model", record.model))
    top.append(el("span", "rec-credits", `${fmtRecordCredits(record.credits)} credits`))
    const tokens = []
    if (record.inputTokens > 0) tokens.push(`输入 ${fmtInt(record.inputTokens)}`)
    if (record.outputTokens > 0) tokens.push(`输出 ${fmtInt(record.outputTokens)}`)
    if (record.cacheReadTokens > 0) tokens.push(`缓存读 ${fmtInt(record.cacheReadTokens)}`)
    if (record.cacheCreationTokens > 0) tokens.push(`缓存写 ${fmtInt(record.cacheCreationTokens)}`)
    li.append(top)
    if (tokens.length) li.append(el("span", "rec-tokens", tokens.join(" · ")))
    list.append(li)
  }
  container.append(list)
}

function renderTurnsPanel(panel) {
  const detail = state.detail
  const turns = detail.turns
  if (turns.loading && turns.list.length === 0) {
    panel.append(el("p", "detail-note", "正在按轮次汇总…"))
    return
  }
  if (turns.error && turns.list.length === 0) {
    panel.append(el("p", "detail-note error", turns.error))
    const retry = el("button", "ghost", "重试")
    retry.type = "button"
    retry.addEventListener("click", () => { void loadTurns() })
    panel.append(retry)
    return
  }
  if (turns.list.length === 0) {
    panel.append(el("p", "detail-note", turns.loaded ? "该筛选范围内没有计费记录。" : "暂无轮次数据。"))
    return
  }
  const summary = `共 ${fmtInt(turns.total)} 轮 · 合计 ${fmtCredits(turns.credits)} credits · 模型调用 ${fmtInt(turns.callCount)} 次`
  panel.append(el("p", "detail-note", turns.compactCount > 0 ? `${summary} · 上下文压缩 ${fmtInt(turns.compactCount)} 次` : summary))
  const list = el("ul", "turns")
  turns.list.forEach((turn, position) => {
    const open = detail.expandedTurn === turn.index
    const item = el("li", `turn${open ? " open" : ""}`)
    const head = el("button", "turn-head")
    head.type = "button"
    head.setAttribute("aria-expanded", String(open))
    const bodyId = `turn-detail-${position}`
    head.setAttribute("aria-controls", bodyId)
    head.append(el("span", "turn-no", turn.index === 0 ? "起始" : `#${turn.index}`))
    const main = el("span", "turn-main")
    main.append(el("span", "turn-prompt", turn.prompt))
    const metaParts = [`${fmtInt(turn.callCount)} 次调用`]
    if (turn.compactCount > 0) metaParts.push(`${fmtInt(turn.compactCount)} 次压缩`)
    metaParts.push(`${fmtTime(turn.firstAt)} ~ ${fmtTime(turn.lastAt)}`)
    main.append(el("span", "turn-meta", metaParts.join(" · ")))
    head.append(main, el("span", "turn-credit", `${fmtCredits(turn.credits)} credits`))
    head.addEventListener("click", () => toggleTurn(turn.index))
    item.append(head)
    if (open) {
      const body = el("div", "turn-body")
      body.id = bodyId
      renderTurnCalls(body, turn.index)
      item.append(body)
    }
    list.append(item)
  })
  panel.append(list)
  if (turns.total > turns.list.length) {
    panel.append(el("p", "detail-note", `仅显示前 ${fmtInt(turns.list.length)} 轮，可缩小时间范围后刷新。`))
  }
}

function renderTurnCalls(container, index) {
  const bucket = state.detail.turnCalls[index]
  if (!bucket || bucket.loading) {
    container.append(el("p", "detail-note", "正在读取该轮调用…"))
    return
  }
  if (bucket.error && bucket.list.length === 0) {
    container.append(el("p", "detail-note error", bucket.error))
    const retry = el("button", "ghost", "重试")
    retry.type = "button"
    retry.addEventListener("click", () => { void loadTurnCalls(index, true) })
    container.append(retry)
    return
  }
  const chips = modelChips(bucket.models, bucket.compactCount, bucket.compactCredits)
  if (chips) container.append(chips)
  const note = `${fmtInt(bucket.list.length)} 条计费记录 · 合计 ${fmtCredits(bucket.credits)} credits`
  container.append(el("p", "detail-note", bucket.done ? note : `${note}（仅显示前 ${fmtInt(bucket.list.length)} 条）`))
  if (bucket.list.length > 0) renderRecordList(container, bucket.list)
  else container.append(el("p", "detail-note", "该轮没有计费记录。"))
}

function renderCallsPanel(panel) {
  const calls = state.detail.calls
  if (calls.loading && calls.list.length === 0) {
    panel.append(el("p", "detail-note", "正在读取调用明细…"))
    return
  }
  if (calls.error && calls.list.length === 0) {
    panel.append(el("p", "detail-note error", calls.error))
    const retry = el("button", "ghost", "重试")
    retry.type = "button"
    retry.addEventListener("click", () => { void loadCallsPage() })
    panel.append(retry)
    return
  }
  if (calls.loaded) {
    const chips = modelChips(calls.models, calls.compactCount, calls.compactCredits)
    if (chips) panel.append(chips)
    panel.append(el("p", "detail-note", `计费记录（最新在前）：已显示 ${fmtInt(calls.list.length)} / ${fmtInt(calls.total)} 条`))
  }
  if (calls.list.length === 0) {
    panel.append(el("p", "detail-note", calls.loaded ? "该筛选范围内没有计费记录。" : "暂无记录。"))
    return
  }
  renderRecordList(panel, calls.list)
  if (calls.error) panel.append(el("p", "detail-note error", `加载失败：${calls.error}`))
  if (!calls.done) {
    const more = el("button", "ghost", calls.loading ? "正在加载…" : calls.error ? "重试加载" : "加载更多")
    more.type = "button"
    more.disabled = calls.loading
    more.addEventListener("click", () => { void loadCallsPage() })
    panel.append(more)
  }
}

async function loadTurns() {
  const detail = state.detail
  if (!detail) return
  const bucket = detail.turns
  bucket.loading = true
  bucket.error = null
  paintDetail()
  try {
    const filters = currentFilters()
    const args = { sessionId: detail.sessionId, sort: "chrono", limit: 500, offset: 0 }
    if (filters.since) args.since = filters.since
    const data = await callTool("credit_session_turns", args)
    if (state.closed || state.detail !== detail) return
    bucket.list = Array.isArray(data.turns) ? data.turns : []
    bucket.total = Number.isInteger(data.total) ? data.total : bucket.list.length
    bucket.credits = data.credits ?? 0
    bucket.callCount = data.callCount ?? 0
    bucket.compactCount = data.compactCount ?? 0
    bucket.compactCredits = data.compactCredits ?? 0
    bucket.loaded = true
  } catch (error) {
    if (state.closed || state.detail !== detail) return
    bucket.error = error.message
  } finally {
    if (state.detail === detail) {
      bucket.loading = false
      paintDetail()
    }
  }
}

async function loadCallsPage() {
  const detail = state.detail
  if (!detail) return
  const calls = detail.calls
  if (calls.loading) return
  calls.loading = true
  calls.error = null
  paintDetail()
  try {
    const filters = currentFilters()
    const args = { sessionId: detail.sessionId, order: "desc", limit: 100, offset: calls.list.length }
    if (filters.since) args.since = filters.since
    const data = await callTool("credit_session_detail", args)
    if (state.closed || state.detail !== detail) return
    calls.models = Array.isArray(data.models) ? data.models : []
    calls.compactCount = data.compactCount ?? 0
    calls.compactCredits = data.compactCredits ?? 0
    calls.list = calls.list.concat(Array.isArray(data.records) ? data.records : [])
    calls.total = Number.isInteger(data.total) ? data.total : calls.list.length
    calls.done = calls.list.length >= calls.total
    calls.loaded = true
  } catch (error) {
    if (state.closed || state.detail !== detail) return
    calls.error = error.message
  } finally {
    if (state.detail === detail) {
      calls.loading = false
      paintDetail()
    }
  }
}

async function loadTurnCalls(index, force = false) {
  const detail = state.detail
  if (!detail) return
  let bucket = detail.turnCalls[index]
  if (!bucket || force) {
    bucket = { list: [], total: 0, done: false, loading: true, loaded: false, error: null, models: [], compactCount: 0, compactCredits: 0, credits: 0 }
    detail.turnCalls[index] = bucket
    paintDetail()
  }
  if (bucket.loaded && !force) return
  bucket.loading = true
  bucket.error = null
  try {
    const filters = currentFilters()
    const args = { sessionId: detail.sessionId, turn: index, order: "asc", limit: 500 }
    if (filters.since) args.since = filters.since
    const data = await callTool("credit_session_detail", args)
    if (state.closed || state.detail !== detail || state.detail.turnCalls[index] !== bucket) return
    bucket.list = Array.isArray(data.records) ? data.records : []
    bucket.total = Number.isInteger(data.total) ? data.total : bucket.list.length
    bucket.done = bucket.list.length >= bucket.total
    bucket.models = Array.isArray(data.models) ? data.models : []
    bucket.compactCount = data.compactCount ?? 0
    bucket.compactCredits = data.compactCredits ?? 0
    bucket.credits = data.credits ?? 0
    bucket.loaded = true
  } catch (error) {
    if (state.closed || state.detail !== detail) return
    bucket.error = error.message
  } finally {
    if (state.detail && state.detail.turnCalls[index] === bucket) {
      bucket.loading = false
      paintDetail()
    }
  }
}

function switchMode(mode) {
  const detail = state.detail
  if (!detail || detail.mode === mode) return
  detail.mode = mode
  if (mode === "calls" && !detail.calls.loaded && !detail.calls.loading) void loadCallsPage()
  paintDetail()
}

function toggleTurn(index) {
  const detail = state.detail
  if (!detail) return
  const opening = detail.expandedTurn !== index
  detail.expandedTurn = opening ? index : null
  if (opening && !detail.turnCalls[index]) void loadTurnCalls(index)
  else paintDetail()
}

function toggleSession(row) {
  if (state.closed) return
  if (state.expanded === row.sessionId) {
    resetDetail()
    renderSessions()
    return
  }
  state.expanded = row.sessionId
  state.detail = {
    sessionId: row.sessionId,
    key: filterKey(),
    mode: "turns",
    turns: { list: [], total: 0, credits: 0, callCount: 0, compactCount: 0, compactCredits: 0, loading: false, loaded: false, error: null },
    calls: { list: [], total: 0, done: false, loading: false, loaded: false, error: null, models: [], compactCount: 0, compactCredits: 0 },
    expandedTurn: null,
    turnCalls: {},
  }
  state.detailEl = null
  renderSessions()
  void loadTurns()
}

function applyFilters() {
  resetDetail()
  void refresh()
}

function onQueryInput() {
  clearTimeout(searchTimer)
  searchTimer = setTimeout(applyFilters, 350)
}

function dispose() {
  if (state.closed) return
  state.closed = true
  clearTimeout(searchTimer)
  for (const task of state.pending.values()) {
    clearTimeout(task.timer)
    task.reject(new Error("应用已关闭。"))
  }
  state.pending.clear()
  window.removeEventListener("message", receive)
  window.removeEventListener("pagehide", dispose)
  refreshBtn.disabled = true
  report("应用已关闭")
}

function receive(event) {
  if (event.source !== window.parent || state.closed) return
  const message = event.data
  if (!message || typeof message !== "object" || message.jsonrpc !== "2.0") return
  if (!message.method && state.pending.has(message.id)) {
    const task = state.pending.get(message.id)
    if (!("error" in message) && !("result" in message)) return
    state.pending.delete(message.id)
    clearTimeout(task.timer)
    if (message.error) task.reject(new Error("宿主未完成请求，请点击刷新重试。"))
    else task.resolve(message.result)
    return
  }
  if (message.method === "ui/notifications/tool-result") {
    try {
      applySnapshot(message.params)
      report(`已同步 · ${clock()}`)
    } catch (error) {
      report(error.message, true)
    }
  } else if (message.method === "ui/notifications/host-context-changed") {
    applyHostContext(message.params ?? {})
  } else if (message.method === "ui/notifications/tool-cancelled") {
    report("读取已取消，可点击刷新重试。", true)
  } else if (message.id !== undefined) {
    if (message.method === "ping") send({ id: message.id, result: {} })
    else if (message.method === "ui/resource-teardown") {
      send({ id: message.id, result: {} })
      dispose()
    } else send({ id: message.id, error: { code: -32601, message: "Method not supported" } })
  }
}

window.addEventListener("message", receive)
window.addEventListener("pagehide", dispose)
refreshBtn.addEventListener("click", () => { void refresh() })
rangeSel.addEventListener("change", applyFilters)
workspaceSel.addEventListener("change", applyFilters)
sortSel.addEventListener("change", () => { void refresh() })
queryInput.addEventListener("input", onQueryInput)

if (window.parent === window) {
  report("请在 Qoder 中打开此插件页面；直接打开 HTML 文件无法连接到宿主。", true)
} else {
  request("ui/initialize", {
    protocolVersion: "2026-01-26",
    appInfo: { name: "credit-tracker", version: "0.2.0" },
    appCapabilities: { availableDisplayModes: ["fullscreen"] },
  }).then((result) => {
    if (state.closed) return
    if (result?.protocolVersion !== "2026-01-26") throw new Error("宿主协议版本不匹配，请更新客户端。")
    state.ready = Boolean(result.hostCapabilities?.serverTools)
    applyHostContext(result.hostContext ?? {})
    send({ method: "ui/notifications/initialized", params: {} })
    controls()
    if (state.ready) report(state.summary ? `已同步 · ${clock()}` : "已连接，正在等待会话记录…")
    else report("当前宿主不支持数据读取，仅可查看初始记录。")
  }).catch((error) => { if (!state.closed) report(error.message, true) })
}
