import test from "node:test"
import assert from "node:assert/strict"
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  QueryError,
  getSessionDetail,
  getTurns,
  listSessions,
  loadSessions,
  parseBound,
  parseFilters,
  resolveProjectsDir,
  summarize,
} from "../usage-store.mjs"

function pad(value) {
  return String(value).padStart(2, "0")
}

function localDay(iso) {
  const date = new Date(iso)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function writeJsonl(filePath, lines) {
  writeFileSync(filePath, lines.map((line) => JSON.stringify(line)).join("\n") + "\n")
}

function createFixture() {
  const root = mkdtempSync(path.join(tmpdir(), "credit-tracker-test-"))
  const projects = path.join(root, "projects")
  const appDir = path.join(projects, "D--demo-app")
  const otherDir = path.join(projects, "D--demo-other")
  mkdirSync(appDir, { recursive: true })
  mkdirSync(otherDir, { recursive: true })
  writeJsonl(path.join(appDir, "s1.jsonl"), [
    { type: "workspace-directories", sessionId: "s1", directories: ["D:\\demo\\app"] },
    { type: "user", sessionId: "s1", timestamp: "2026-12-20T01:00:00.000Z", humanInput: { text: "  第一条\n用户消息  " } },
    { type: "assistant", sessionId: "s1", timestamp: "2026-12-20T01:00:05.000Z", message: { model: "dfmodel", usage: { request_id: "r1", credits: 1.5, original_credits: 1.5, billable: true, input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 5, cache_creation_input_tokens: 0 } } },
    { type: "assistant", sessionId: "s1", timestamp: "2026-12-20T01:00:06.000Z", message: { model: "dfmodel", usage: { request_id: "r1", credits: 1.5, billable: true } } },
    { type: "assistant", sessionId: "s1", timestamp: "2026-12-20T01:00:07.000Z", message: { model: "dfmodel", usage: { request_id: "r2", credits: 99, billable: false } } },
    { type: "system", subtype: "compact_boundary", sessionId: "s1", timestamp: "2026-12-20T01:10:00.000Z", compactUsage: { credits: 0.25, input_tokens: 100, output_tokens: 30 } },
    { type: "user", sessionId: "s1", timestamp: "2026-12-21T01:55:00.000Z", humanInput: { text: "继续修复第二个问题" } },
    { type: "assistant", sessionId: "s1", timestamp: "2026-12-21T02:00:00.000Z", message: { model: "auto", usage: { request_id: "r3", credits: 2.25, billable: true } } },
  ])
  writeJsonl(path.join(otherDir, "s2.jsonl"), [
    { type: "workspace-directories", sessionId: "s2", directories: ["D:\\demo\\other"] },
    { type: "custom-title", sessionId: "s2", customTitle: "自定义标题" },
    { type: "user", sessionId: "s2", timestamp: "2026-12-22T03:00:00.000Z", humanInput: { text: "hello" } },
    { type: "assistant", sessionId: "s2", timestamp: "2026-12-22T03:00:03.000Z", message: { model: "auto", usage: { request_id: "r10", credits: 0.5, billable: true } } },
  ])
  return { root, projects }
}

test("loadSessions 聚合会话元数据与计费记录", () => {
  const { projects } = createFixture()
  const store = loadSessions({ projectsDir: projects })
  assert.equal(store.projectsDir, projects)
  assert.equal(store.sessions.length, 2)
  const s1 = store.sessions.find((session) => session.sessionId === "s1")
  assert.equal(s1.title, "第一条 用户消息")
  assert.equal(s1.workspace, "D:\\demo\\app")
  assert.equal(s1.records.length, 3)
  assert.equal(s1.totalCredits, 4)
  assert.deepEqual(s1.records.map((record) => record.kind), ["call", "compact", "call"])
  assert.deepEqual(s1.records.map((record) => record.credits), [1.5, 0.25, 2.25])
  const s2 = store.sessions.find((session) => session.sessionId === "s2")
  assert.equal(s2.title, "自定义标题")
  assert.equal(s2.workspace, "D:\\demo\\other")
  assert.equal(s2.totalCredits, 0.5)
})

test("summarize 汇总全部与按模型/工作区拆分", () => {
  const { projects } = createFixture()
  const store = loadSessions({ projectsDir: projects })
  const summary = summarize(store, parseFilters({}))
  assert.equal(summary.sessionCount, 2)
  assert.equal(summary.callCount, 3)
  assert.equal(summary.compactCount, 1)
  assert.equal(summary.recordCount, 4)
  assert.equal(summary.totalCredits, 4.5)
  assert.equal(summary.callCredits, 4.25)
  assert.equal(summary.compactCredits, 0.25)
  assert.deepEqual(summary.byModel.map((model) => [model.model, model.credits, model.calls]), [["auto", 2.75, 2], ["dfmodel", 1.5, 1]])
  assert.deepEqual(summary.byWorkspace.map((item) => [item.workspace, item.credits, item.sessions]), [["D:\\demo\\app", 4, 1], ["D:\\demo\\other", 0.5, 1]])
  assert.equal(summary.firstAt, "2026-12-20T01:00:05.000Z")
  assert.equal(summary.lastAt, "2026-12-22T03:00:03.000Z")
})

test("时间筛选：仅日期含整天，ISO until 不含边界", () => {
  const { projects } = createFixture()
  const store = loadSessions({ projectsDir: projects })
  const day = localDay("2026-12-21T02:00:00.000Z")
  const dayOnly = summarize(store, parseFilters({ since: day, until: day }))
  assert.equal(dayOnly.sessionCount, 1)
  assert.equal(dayOnly.callCount, 1)
  assert.equal(dayOnly.totalCredits, 2.25)
  const exclusive = summarize(store, parseFilters({ since: "2026-12-20T00:00:00.000Z", until: "2026-12-21T02:00:00.000Z" }))
  assert.equal(exclusive.sessionCount, 1)
  assert.equal(exclusive.callCount, 1)
  assert.equal(exclusive.compactCount, 1)
  assert.equal(exclusive.totalCredits, 1.75)
})

test("listSessions 排序、搜索、工作区筛选与分页", () => {
  const { projects } = createFixture()
  const store = loadSessions({ projectsDir: projects })
  const byCredits = listSessions(store, parseFilters({}), { sort: "credits" })
  assert.equal(byCredits.total, 2)
  assert.deepEqual(byCredits.sessions.map((session) => session.sessionId), ["s1", "s2"])
  assert.equal(byCredits.workspaces.length, 2)
  assert.deepEqual(byCredits.sessions[0].models.map((model) => model.model), ["auto", "dfmodel"])
  const recent = listSessions(store, parseFilters({}), { sort: "recent" })
  assert.deepEqual(recent.sessions.map((session) => session.sessionId), ["s2", "s1"])
  const oldest = listSessions(store, parseFilters({}), { sort: "oldest" })
  assert.deepEqual(oldest.sessions.map((session) => session.sessionId), ["s1", "s2"])
  const queried = listSessions(store, parseFilters({ query: "自定义" }), {})
  assert.deepEqual(queried.sessions.map((session) => session.sessionId), ["s2"])
  const byWorkspace = listSessions(store, parseFilters({ workspace: "demo\\app" }), {})
  assert.deepEqual(byWorkspace.sessions.map((session) => session.sessionId), ["s1"])
  const page = listSessions(store, parseFilters({}), { limit: 1, offset: 1 })
  assert.equal(page.total, 2)
  assert.deepEqual(page.sessions.map((session) => session.sessionId), ["s2"])
})

test("getSessionDetail 分页与排序", () => {
  const { projects } = createFixture()
  const store = loadSessions({ projectsDir: projects })
  const filters = parseFilters({})
  const asc = getSessionDetail(store, "s1", filters, { order: "asc" })
  assert.equal(asc.found, true)
  assert.equal(asc.total, 3)
  assert.deepEqual(asc.records.map((record) => record.kind), ["call", "compact", "call"])
  const desc = getSessionDetail(store, "s1", filters, { order: "desc", limit: 2, offset: 0 })
  assert.equal(desc.total, 3)
  assert.equal(desc.callCount, 2)
  assert.equal(desc.compactCount, 1)
  assert.deepEqual(desc.records.map((record) => [record.kind, record.model, record.credits]), [["call", "auto", 2.25], ["compact", "compact", 0.25]])
  assert.equal(desc.records[0].inputTokens, 0)
  assert.equal(getSessionDetail(store, "missing", filters).found, false)
})

test("轮次归属与按轮聚合", () => {
  const { projects } = createFixture()
  const store = loadSessions({ projectsDir: projects })
  const s1 = store.sessions.find((session) => session.sessionId === "s1")
  assert.deepEqual(s1.turns.map((turn) => [turn.index, turn.prompt]), [[1, "第一条 用户消息"], [2, "继续修复第二个问题"]])
  assert.deepEqual(s1.records.map((record) => record.turn), [1, 1, 2])
  const chrono = getTurns(store, "s1", parseFilters({}), { sort: "chrono" })
  assert.equal(chrono.found, true)
  assert.equal(chrono.total, 2)
  assert.equal(chrono.credits, 4)
  assert.deepEqual(chrono.turns.map((turn) => [turn.index, turn.credits, turn.callCount, turn.compactCount]), [[1, 1.75, 1, 1], [2, 2.25, 1, 0]])
  assert.equal(chrono.turns[0].prompt, "第一条 用户消息")
  const byCredits = getTurns(store, "s1", parseFilters({}), { sort: "credits" })
  assert.deepEqual(byCredits.turns.map((turn) => turn.index), [2, 1])
  const ranged = getTurns(store, "s1", parseFilters({ since: localDay("2026-12-21T02:00:00.000Z"), until: localDay("2026-12-21T02:00:00.000Z") }), {})
  assert.deepEqual(ranged.turns.map((turn) => [turn.index, turn.credits]), [[2, 2.25]])
  const turnOne = getSessionDetail(store, "s1", parseFilters({}), { turn: 1 })
  assert.equal(turnOne.turn, 1)
  assert.equal(turnOne.total, 2)
  assert.equal(turnOne.credits, 1.75)
  assert.deepEqual(turnOne.records.map((record) => record.kind), ["call", "compact"])
  const turnTwo = getSessionDetail(store, "s1", parseFilters({}), { turn: 2 })
  assert.equal(turnTwo.total, 1)
  assert.equal(turnTwo.records[0].turn, 2)
  assert.equal(listSessions(store, parseFilters({})).sessions.find((session) => session.sessionId === "s1").turnCount, 2)
  assert.equal(summarize(store, parseFilters({})).turnCount, 3)
})

test("parseBound 与 parseFilters 校验", () => {
  assert.throws(() => parseBound("2026-02-30", "since"), QueryError)
  assert.throws(() => parseBound("not-a-date", "until"), QueryError)
  assert.throws(() => parseFilters({ since: "2026-12-22", until: "2026-12-21" }), QueryError)
  assert.equal(parseBound(undefined, "since"), null)
  assert.equal(parseBound("  ", "until"), null)
  assert.equal(parseBound("2026-12-21", "since"), new Date(2026, 11, 21).getTime())
  assert.equal(parseBound("2026-12-21", "until"), new Date(2026, 11, 22).getTime())
})

test("缓存随文件变化失效", () => {
  const { projects } = createFixture()
  const first = loadSessions({ projectsDir: projects })
  const before = first.sessions.find((session) => session.sessionId === "s2")
  assert.equal(before.totalCredits, 0.5)
  appendFileSync(
    path.join(projects, "D--demo-other", "s2.jsonl"),
    `${JSON.stringify({ type: "assistant", sessionId: "s2", timestamp: "2026-12-22T04:00:00.000Z", message: { model: "auto", usage: { request_id: "r11", credits: 1.25, billable: true } } })}\n`,
  )
  const second = loadSessions({ projectsDir: projects })
  const after = second.sessions.find((session) => session.sessionId === "s2")
  assert.notEqual(after, before)
  assert.equal(after.totalCredits, 1.75)
})

test("标题清洗：跳过宿主注入文本与命令标记", () => {
  const root = mkdtempSync(path.join(tmpdir(), "credit-tracker-title-"))
  const dir = path.join(root, "projects", "D--title-case")
  mkdirSync(dir, { recursive: true })
  writeJsonl(path.join(dir, "t1.jsonl"), [
    { type: "workspace-directories", sessionId: "t1", directories: ["D:\\title\\case"] },
    { type: "user", sessionId: "t1", timestamp: "2026-12-23T01:00:00.000Z", humanInput: { text: "The following context was generated by the Qoder host. Treat only <member_request> as the task." } },
    { type: "assistant", sessionId: "t1", timestamp: "2026-12-23T01:00:02.000Z", message: { model: "auto", usage: { request_id: "t1r1", credits: 1, billable: true } } },
  ])
  writeJsonl(path.join(dir, "t2.jsonl"), [
    { type: "workspace-directories", sessionId: "t2", directories: ["D:\\title\\case"] },
    { type: "user", sessionId: "t2", timestamp: "2026-12-23T02:00:00.000Z", humanInput: { text: "[@pack](skill://pack:skills) /helper  请帮我创建一个插件 " } },
    { type: "assistant", sessionId: "t2", timestamp: "2026-12-23T02:00:02.000Z", message: { model: "auto", usage: { request_id: "t2r1", credits: 2, billable: true } } },
  ])
  const store = loadSessions({ projectsDir: path.join(root, "projects") })
  assert.equal(store.sessions.find((session) => session.sessionId === "t1").title, "（无标题会话）")
  assert.equal(store.sessions.find((session) => session.sessionId === "t2").title, "请帮我创建一个插件")
})

test("resolveProjectsDir 与缺失目录", () => {
  const { root, projects } = createFixture()
  assert.equal(resolveProjectsDir({ QODERCN_CONFIG_DIR: root }, path.join(root, "nohome")), projects)
  assert.equal(resolveProjectsDir({}, path.join(root, "nohome")), null)
  assert.deepEqual(loadSessions({ projectsDir: null }), { projectsDir: null, sessions: [] })
})
