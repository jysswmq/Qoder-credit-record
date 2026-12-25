import { readdirSync, readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"

export class QueryError extends Error {}

const fileCache = new Map()
const TITLE_LIMIT = 80
const PROMPT_LIMIT = 70

export function resolveProjectsDir(env = process.env, home = homedir()) {
  const candidates = []
  if (env.QODERCN_CONFIG_DIR) candidates.push(path.join(env.QODERCN_CONFIG_DIR, "projects"))
  if (env.QODER_CONFIG_DIR) candidates.push(path.join(env.QODER_CONFIG_DIR, "projects"))
  candidates.push(path.join(home, ".qoder-cn", "projects"))
  candidates.push(path.join(home, ".qoder", "projects"))
  for (const dir of candidates) {
    try {
      if (statSync(dir).isDirectory()) return dir
    } catch {
      // try the next candidate
    }
  }
  return null
}

export function loadSessions(options = {}) {
  const projectsDir = options.projectsDir !== undefined ? options.projectsDir : resolveProjectsDir()
  if (!projectsDir) {
    fileCache.clear()
    return { projectsDir: null, sessions: [] }
  }
  const seen = new Set()
  const sessions = []
  for (const info of listSessionFiles(projectsDir)) {
    let stat
    try {
      stat = statSync(info.filePath)
    } catch {
      continue
    }
    const key = `${stat.mtimeMs}:${stat.size}`
    const cached = fileCache.get(info.filePath)
    let session
    if (cached && cached.key === key) session = cached.session
    else {
      try {
        session = parseSessionFile(info.filePath, info.sessionId, info.projectSlug, stat)
      } catch {
        continue
      }
    }
    fileCache.set(info.filePath, { key, session })
    seen.add(info.filePath)
    sessions.push(session)
  }
  for (const filePath of [...fileCache.keys()]) {
    if (!seen.has(filePath)) fileCache.delete(filePath)
  }
  return { projectsDir, sessions }
}

function listSessionFiles(projectsDir) {
  const files = []
  let projectDirs
  try {
    projectDirs = readdirSync(projectsDir, { withFileTypes: true })
  } catch {
    return files
  }
  for (const entry of projectDirs) {
    if (!entry.isDirectory()) continue
    const dir = path.join(projectsDir, entry.name)
    let children
    try {
      children = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const child of children) {
      if (!child.isFile() || !child.name.endsWith(".jsonl")) continue
      files.push({
        projectSlug: entry.name,
        sessionId: child.name.slice(0, -".jsonl".length),
        filePath: path.join(dir, child.name),
      })
    }
  }
  return files
}

function parseSessionFile(filePath, sessionId, projectSlug, stat) {
  const lines = readFileSync(filePath, "utf8").split("\n")
  let title = null
  let customTitle = null
  let workspace = null
  let turnIndex = 0
  const turns = []
  const records = []
  const seenRequests = new Set()
  for (const line of lines) {
    if (line.length < 8) continue
    if (!workspace && line.includes("\"workspace-directories\"")) {
      try {
        const o = JSON.parse(line)
        if (o.type === "workspace-directories" && Array.isArray(o.directories) && typeof o.directories[0] === "string" && o.directories[0]) {
          workspace = o.directories[0]
        }
      } catch {
        // skip malformed line
      }
    }
    if (line.includes("\"custom-title\"")) {
      try {
        const o = JSON.parse(line)
        if (o.type === "custom-title" && typeof o.customTitle === "string") {
          const cleaned = cleanTitle(o.customTitle)
          if (cleaned) customTitle = cleaned
        }
      } catch {
        // skip malformed line
      }
    }
    if (line.includes("\"humanInput\"") && line.includes("\"type\":\"user\"")) {
      try {
        const o = JSON.parse(line)
        if (o.type === "user" && o.humanInput && typeof o.humanInput.text === "string") {
          const prompt = summarizePrompt(o.humanInput.text)
          if (prompt) {
            turnIndex += 1
            const ts = typeof o.timestamp === "string" ? o.timestamp : null
            turns.push({ index: turnIndex, prompt, ts, tsMs: toMs(ts) })
            if (!title) title = cleanTitle(o.humanInput.text)
          }
        }
      } catch {
        // skip malformed line
      }
    }
    if (!line.includes("\"credits\"")) continue
    let o
    try {
      o = JSON.parse(line)
    } catch {
      continue
    }
    if (o.type === "assistant") {
      const usage = o.message && o.message.usage
      if (!usage || typeof usage.credits !== "number" || !Number.isFinite(usage.credits) || usage.billable === false) continue
      const requestId = typeof usage.request_id === "string" && usage.request_id ? usage.request_id : null
      if (requestId) {
        if (seenRequests.has(requestId)) continue
        seenRequests.add(requestId)
      }
      const ts = typeof o.timestamp === "string" ? o.timestamp : null
      records.push({
        kind: "call",
        ts,
        tsMs: toMs(ts),
        turn: turnIndex,
        model: typeof o.message.model === "string" && o.message.model ? o.message.model : "unknown",
        credits: usage.credits,
        inputTokens: tokenCount(usage.input_tokens),
        outputTokens: tokenCount(usage.output_tokens),
        cacheReadTokens: tokenCount(usage.cache_read_input_tokens),
        cacheCreationTokens: tokenCount(usage.cache_creation_input_tokens),
      })
    } else if (o.type === "system" && o.compactUsage && typeof o.compactUsage.credits === "number" && Number.isFinite(o.compactUsage.credits)) {
      const usage = o.compactUsage
      const ts = typeof o.timestamp === "string" ? o.timestamp : null
      records.push({
        kind: "compact",
        ts,
        tsMs: toMs(ts),
        turn: turnIndex,
        model: "compact",
        credits: usage.credits,
        inputTokens: tokenCount(usage.input_tokens),
        outputTokens: tokenCount(usage.output_tokens),
        cacheReadTokens: tokenCount(usage.cache_read_input_tokens),
        cacheCreationTokens: tokenCount(usage.cache_creation_input_tokens),
      })
    }
  }
  records.sort((a, b) => a.tsMs - b.tsMs)
  let firstMs = 0
  let lastMs = 0
  let totalCredits = 0
  for (const record of records) {
    totalCredits += record.credits
    if (!record.tsMs) continue
    if (!firstMs || record.tsMs < firstMs) firstMs = record.tsMs
    if (record.tsMs > lastMs) lastMs = record.tsMs
  }
  if (!firstMs) {
    firstMs = stat.mtimeMs
    lastMs = stat.mtimeMs
  }
  return {
    sessionId,
    projectSlug,
    title: customTitle || title || "（无标题会话）",
    workspace: workspace || projectSlug,
    startedAt: isoOf(firstMs),
    updatedAt: isoOf(lastMs),
    totalCredits,
    turns,
    records,
  }
}

function cleanTitle(value) {
  const text = plainPrompt(value)
  if (!text || isBoilerplate(text)) return null
  return truncate(text, TITLE_LIMIT)
}

function summarizePrompt(value) {
  const text = plainPrompt(value)
  if (!text) return null
  return truncate(text, PROMPT_LIMIT)
}

function plainPrompt(value) {
  return String(value)
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, " ")
    .replace(/^(?:\s*\[[^\]]*\]\([^)]*\)\s*)+/, " ")
    .replace(/^(?:\s*\/[A-Za-z0-9_.:-]+(?=\s|$)\s*)+/, " ")
    .replace(/\s+/g, " ")
    .trim()
}

function truncate(text, limit) {
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}

function isBoilerplate(text) {
  return /^the following context was generated by the qoder host\b/i.test(text)
    || /^<member_request\b/i.test(text)
}

function toMs(value) {
  if (typeof value !== "string" || !value) return 0
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : 0
}

function isoOf(ms) {
  return ms ? new Date(ms).toISOString() : null
}

function tokenCount(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0
}

export function parseBound(value, kind) {
  if (value === undefined || value === null) return null
  if (typeof value !== "string") throw new QueryError(`${kind} 必须是字符串。`)
  const text = value.trim()
  if (!text) return null
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text)
  if (dateOnly) {
    const year = Number(dateOnly[1])
    const month = Number(dateOnly[2])
    const day = Number(dateOnly[3])
    const start = new Date(year, month - 1, day)
    if (start.getFullYear() !== year || start.getMonth() !== month - 1 || start.getDate() !== day) {
      throw new QueryError(`${kind} 不是有效日期：${text}`)
    }
    if (kind === "until") return new Date(year, month - 1, day + 1).getTime()
    return start.getTime()
  }
  const ms = Date.parse(text)
  if (!Number.isFinite(ms)) throw new QueryError(`${kind} 无法解析：${text}。请使用 YYYY-MM-DD 或 ISO 8601 时间。`)
  return ms
}

export function parseFilters(input = {}) {
  const sinceMs = parseBound(input.since, "since")
  const untilMs = parseBound(input.until, "until")
  if (sinceMs !== null && untilMs !== null && sinceMs >= untilMs) throw new QueryError("since 必须早于 until。")
  return {
    sinceMs,
    untilMs,
    workspace: optionalText(input.workspace),
    query: optionalText(input.query),
    sessionId: optionalText(input.sessionId),
  }
}

function optionalText(value) {
  if (value === undefined || value === null) return null
  const text = String(value).trim()
  return text ? text : null
}

function hasRange(filters) {
  return filters.sinceMs !== null || filters.untilMs !== null
}

function filterRecords(records, filters) {
  if (!hasRange(filters)) return records
  return records.filter((record) => {
    if (!record.tsMs) return false
    if (filters.sinceMs !== null && record.tsMs < filters.sinceMs) return false
    if (filters.untilMs !== null && record.tsMs >= filters.untilMs) return false
    return true
  })
}

function matchesQuery(session, query) {
  const needle = query.toLowerCase()
  return session.title.toLowerCase().includes(needle)
    || session.workspace.toLowerCase().includes(needle)
    || session.sessionId.toLowerCase().includes(needle)
}

function byCreditsDesc(a, b) {
  return b.credits - a.credits || b.calls - a.calls
}

function buildEntry(session, records) {
  let credits = 0
  let callCredits = 0
  let compactCredits = 0
  let callCount = 0
  let compactCount = 0
  let firstMs = 0
  let lastMs = 0
  const modelMap = new Map()
  const turnSet = new Set()
  for (const record of records) {
    credits += record.credits
    turnSet.add(record.turn)
    if (record.kind === "compact") {
      compactCredits += record.credits
      compactCount += 1
    } else {
      callCredits += record.credits
      callCount += 1
      const model = modelMap.get(record.model) || { model: record.model, credits: 0, calls: 0 }
      model.credits += record.credits
      model.calls += 1
      modelMap.set(record.model, model)
    }
    if (record.tsMs) {
      if (!firstMs || record.tsMs < firstMs) firstMs = record.tsMs
      if (record.tsMs > lastMs) lastMs = record.tsMs
    }
  }
  return {
    session,
    credits,
    callCredits,
    compactCredits,
    callCount,
    compactCount,
    turnCount: turnSet.size,
    firstMs,
    lastMs,
    models: [...modelMap.values()].sort(byCreditsDesc),
  }
}

function collectEntries(store, filters) {
  const entries = []
  const workspaceNeedle = filters.workspace ? filters.workspace.toLowerCase() : null
  for (const session of store.sessions) {
    if (filters.sessionId && session.sessionId !== filters.sessionId) continue
    if (workspaceNeedle && !session.workspace.toLowerCase().includes(workspaceNeedle)) continue
    if (filters.query && !matchesQuery(session, filters.query)) continue
    const records = filterRecords(session.records, filters)
    if (records.length === 0) continue
    entries.push(buildEntry(session, records))
  }
  return entries
}

export function summarize(store, filters) {
  const entries = collectEntries(store, filters)
  let totalCredits = 0
  let callCredits = 0
  let compactCredits = 0
  let callCount = 0
  let compactCount = 0
  let turnCount = 0
  let firstMs = 0
  let lastMs = 0
  const modelMap = new Map()
  const workspaceMap = new Map()
  for (const entry of entries) {
    totalCredits += entry.credits
    callCredits += entry.callCredits
    compactCredits += entry.compactCredits
    callCount += entry.callCount
    compactCount += entry.compactCount
    turnCount += entry.turnCount
    if (entry.firstMs && (!firstMs || entry.firstMs < firstMs)) firstMs = entry.firstMs
    if (entry.lastMs > lastMs) lastMs = entry.lastMs
    for (const model of entry.models) {
      const current = modelMap.get(model.model) || { model: model.model, credits: 0, calls: 0 }
      current.credits += model.credits
      current.calls += model.calls
      modelMap.set(model.model, current)
    }
    const workspace = workspaceMap.get(entry.session.workspace) || { workspace: entry.session.workspace, credits: 0, calls: 0, sessions: 0 }
    workspace.credits += entry.credits
    workspace.calls += entry.callCount
    workspace.sessions += 1
    workspaceMap.set(entry.session.workspace, workspace)
  }
  return {
    sessionCount: entries.length,
    recordCount: callCount + compactCount,
    callCount,
    compactCount,
    turnCount,
    totalCredits,
    callCredits,
    compactCredits,
    firstAt: isoOf(firstMs),
    lastAt: isoOf(lastMs),
    byModel: [...modelMap.values()].sort(byCreditsDesc),
    byWorkspace: [...workspaceMap.values()].sort(byCreditsDesc),
  }
}

export function listSessions(store, filters, { sort = "credits", limit = 50, offset = 0 } = {}) {
  const entries = collectEntries(store, filters)
  const compare = sort === "recent"
    ? (a, b) => b.lastMs - a.lastMs || b.credits - a.credits
    : sort === "oldest"
      ? (a, b) => a.firstMs - b.firstMs || b.credits - a.credits
      : (a, b) => b.credits - a.credits || b.lastMs - a.lastMs
  entries.sort(compare)
  const page = entries.slice(offset, offset + limit)
  return {
    total: entries.length,
    offset,
    limit,
    sort,
    sessions: page.map((entry) => ({
      sessionId: entry.session.sessionId,
      title: entry.session.title,
      workspace: entry.session.workspace,
      credits: entry.credits,
      callCount: entry.callCount,
      compactCount: entry.compactCount,
      turnCount: entry.turnCount,
      models: entry.models,
      firstAt: isoOf(entry.firstMs),
      lastAt: isoOf(entry.lastMs),
    })),
    workspaces: workspaceFacet(store.sessions),
  }
}

function workspaceFacet(sessions) {
  const map = new Map()
  for (const session of sessions) {
    if (session.records.length === 0) continue
    const current = map.get(session.workspace) || { workspace: session.workspace, sessions: 0 }
    current.sessions += 1
    map.set(session.workspace, current)
  }
  return [...map.values()].sort((a, b) => b.sessions - a.sessions || a.workspace.localeCompare(b.workspace))
}

export function getSessionDetail(store, sessionId, filters, { order = "asc", limit = 200, offset = 0, turn = null } = {}) {
  const session = store.sessions.find((item) => item.sessionId === sessionId)
  if (!session) return { found: false }
  const records = filterRecords(session.records, filters).filter((record) => turn === null || record.turn === turn)
  const entry = buildEntry(session, records)
  const ordered = order === "desc" ? [...records].reverse() : records
  const page = ordered.slice(offset, offset + limit)
  return {
    found: true,
    session: {
      sessionId: session.sessionId,
      title: session.title,
      workspace: session.workspace,
    },
    turn,
    total: records.length,
    offset,
    limit,
    order,
    turnCount: entry.turnCount,
    credits: entry.credits,
    callCredits: entry.callCredits,
    compactCredits: entry.compactCredits,
    callCount: entry.callCount,
    compactCount: entry.compactCount,
    models: entry.models,
    firstAt: isoOf(entry.firstMs),
    lastAt: isoOf(entry.lastMs),
    records: page.map((record) => ({
      ts: record.ts,
      kind: record.kind,
      turn: record.turn,
      model: record.model,
      credits: record.credits,
      inputTokens: record.inputTokens,
      outputTokens: record.outputTokens,
      cacheReadTokens: record.cacheReadTokens,
      cacheCreationTokens: record.cacheCreationTokens,
    })),
  }
}

export function getTurns(store, sessionId, filters, { sort = "chrono", limit = 100, offset = 0 } = {}) {
  const session = store.sessions.find((item) => item.sessionId === sessionId)
  if (!session) return { found: false }
  const records = filterRecords(session.records, filters)
  const entry = buildEntry(session, records)
  const grouped = new Map()
  for (const record of records) {
    const list = grouped.get(record.turn)
    if (list) list.push(record)
    else grouped.set(record.turn, [record])
  }
  const promptOf = (index) => {
    if (index === 0) return "（首条用户输入之前的调用）"
    const turn = session.turns.find((item) => item.index === index)
    return turn ? turn.prompt : `第 ${index} 轮`
  }
  const turns = [...grouped.entries()].map(([index, list]) => {
    const item = buildEntry(session, list)
    return {
      index,
      prompt: promptOf(index),
      credits: item.credits,
      callCredits: item.callCredits,
      compactCredits: item.compactCredits,
      callCount: item.callCount,
      compactCount: item.compactCount,
      models: item.models,
      firstMs: item.firstMs,
      lastMs: item.lastMs,
      firstAt: isoOf(item.firstMs),
      lastAt: isoOf(item.lastMs),
    }
  })
  const compare = sort === "recent"
    ? (a, b) => b.lastMs - a.lastMs || b.index - a.index
    : sort === "credits"
      ? (a, b) => b.credits - a.credits || b.index - a.index
      : (a, b) => a.index - b.index
  turns.sort(compare)
  return {
    found: true,
    session: {
      sessionId: session.sessionId,
      title: session.title,
      workspace: session.workspace,
    },
    total: turns.length,
    offset,
    limit,
    sort,
    credits: entry.credits,
    callCredits: entry.callCredits,
    compactCredits: entry.compactCredits,
    callCount: entry.callCount,
    compactCount: entry.compactCount,
    firstAt: isoOf(entry.firstMs),
    lastAt: isoOf(entry.lastMs),
    turns: turns.slice(offset, offset + limit).map((turn) => ({
      index: turn.index,
      prompt: turn.prompt,
      credits: turn.credits,
      callCredits: turn.callCredits,
      compactCredits: turn.compactCredits,
      callCount: turn.callCount,
      compactCount: turn.compactCount,
      models: turn.models,
      firstAt: turn.firstAt,
      lastAt: turn.lastAt,
    })),
  }
}
