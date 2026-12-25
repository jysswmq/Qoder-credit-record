import test from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const serverPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "server.mjs")
const APP_MIME = ["text/html;profile=mcp-app"]

function createConfigDir() {
  const root = mkdtempSync(path.join(tmpdir(), "credit-tracker-server-"))
  const dir = path.join(root, "projects", "D--fixture")
  mkdirSync(dir, { recursive: true })
  const lines = [
    { type: "workspace-directories", sessionId: "fx1", directories: ["D:\\fixture"] },
    { type: "user", sessionId: "fx1", timestamp: "2026-12-20T01:00:00.000Z", humanInput: { text: "修复登录页样式" } },
    { type: "assistant", sessionId: "fx1", timestamp: "2026-12-20T01:00:05.000Z", message: { model: "dfmodel", usage: { request_id: "fxr1", credits: 2.5, billable: true, input_tokens: 100, output_tokens: 20 } } },
    { type: "system", subtype: "compact_boundary", sessionId: "fx1", timestamp: "2026-12-20T01:20:00.000Z", compactUsage: { credits: 0.5, input_tokens: 900, output_tokens: 60 } },
    { type: "user", sessionId: "fx1", timestamp: "2026-12-20T02:00:00.000Z", humanInput: { text: "补充移动端断点" } },
    { type: "assistant", sessionId: "fx1", timestamp: "2026-12-20T02:00:04.000Z", message: { model: "auto", usage: { request_id: "fxr2", credits: 1, billable: true } } },
  ]
  writeFileSync(path.join(dir, "fx1.jsonl"), lines.map((line) => JSON.stringify(line)).join("\n") + "\n")
  return root
}

function startServer(configDir, { apps = true } = {}) {
  const child = spawn(process.execPath, [serverPath], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, QODERCN_CONFIG_DIR: configDir },
  })
  let buffer = ""
  const tasks = new Map()
  let seq = 0
  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString("utf8")
    let end
    while ((end = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, end)
      buffer = buffer.slice(end + 1)
      if (!line.trim()) continue
      const message = JSON.parse(line)
      const task = tasks.get(message.id)
      if (task) {
        tasks.delete(message.id)
        task(message)
      }
    }
  })
  const rpc = (method, params, meta) => new Promise((resolve) => {
    const id = ++seq
    tasks.set(id, resolve)
    const callParams = meta ? { ...params, _meta: meta } : params
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params: callParams }) + "\n")
  })
  const initialize = rpc("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: apps ? { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: APP_MIME } } } : {},
  })
  return { child, rpc, initialize }
}

test("MCP Apps 宿主获得入口工具，普通连接只保留只读工具", async () => {
  const configDir = createConfigDir()
  const appHost = startServer(configDir, { apps: true })
  await appHost.initialize
  const appTools = await appHost.rpc("tools/list", {})
  assert.deepEqual(appTools.result.tools.map((tool) => tool.name), ["open_credit_dashboard", "credit_summary", "credit_sessions", "credit_session_turns", "credit_session_detail"])
  const entry = appTools.result.tools[0]
  assert.deepEqual(entry._meta.ui.visibility, ["app"])
  assert.deepEqual(entry._meta["qoder/ui"].entrypoints, [{ type: "global" }])
  appHost.child.kill()

  const cliHost = startServer(configDir, { apps: false })
  await cliHost.initialize
  const cliTools = await cliHost.rpc("tools/list", {})
  assert.deepEqual(cliTools.result.tools.map((tool) => tool.name), ["credit_summary", "credit_sessions", "credit_session_turns", "credit_session_detail"])
  const denied = await cliHost.rpc("tools/call", { name: "open_credit_dashboard", arguments: {} })
  assert.equal(denied.result.isError, true)
  cliHost.child.kill()
})

test("看板入口与只读工具返回真实聚合结果", async () => {
  const configDir = createConfigDir()
  const host = startServer(configDir)
  await host.initialize
  const resource = await host.rpc("resources/read", { uri: "ui://credit-tracker/dashboard.html" })
  assert.equal(resource.result.contents[0].mimeType, "text/html;profile=mcp-app")
  assert.equal(resource.result.contents[0]._meta["qoder/ui"].preferredDisplayMode, "fullscreen")
  assert.ok(resource.result.contents[0].text.includes("Credit 消耗记录"))
  assert.ok(!resource.result.contents[0].text.includes("/* APP_SCRIPT */"), "page script inlined")

  const dashboard = await host.rpc("tools/call", { name: "open_credit_dashboard", arguments: {} })
  const snapshot = dashboard.result.structuredContent
  assert.equal(snapshot.projectsDir, path.join(configDir, "projects"))
  assert.equal(snapshot.summary.sessionCount, 1)
  assert.equal(snapshot.summary.totalCredits, 4)
  assert.equal(snapshot.summary.callCount, 2)
  assert.equal(snapshot.summary.compactCount, 1)
  assert.equal(snapshot.summary.turnCount, 2)
  assert.equal(snapshot.sessions[0].title, "修复登录页样式")
  assert.equal(snapshot.sessions[0].turnCount, 2)
  assert.match(dashboard.result.content[0].text, /看板已就绪/)

  const summary = await host.rpc("tools/call", { name: "credit_summary", arguments: {} })
  assert.match(summary.result.content[0].text, /总消耗：4.00 credits/)
  assert.match(summary.result.content[0].text, /对话轮次：2/)
  const sessions = await host.rpc("tools/call", { name: "credit_sessions", arguments: { query: "登录" } })
  assert.equal(sessions.result.structuredContent.sessions.length, 1)
  const detail = await host.rpc("tools/call", { name: "credit_session_detail", arguments: { sessionId: "fx1", order: "desc", limit: 1 } })
  assert.equal(detail.result.structuredContent.total, 3)
  assert.equal(detail.result.structuredContent.turnCount, 2)
  assert.equal(detail.result.structuredContent.records[0].kind, "call")
  assert.equal(detail.result.structuredContent.records[0].turn, 2)
  host.child.kill()
})

test("credit_session_turns 按轮汇总并可用 turn 过滤明细", async () => {
  const configDir = createConfigDir()
  const host = startServer(configDir)
  await host.initialize
  const turns = await host.rpc("tools/call", { name: "credit_session_turns", arguments: { sessionId: "fx1" } })
  const payload = turns.result.structuredContent
  assert.equal(payload.total, 2)
  assert.equal(payload.credits, 4)
  assert.deepEqual(payload.turns.map((turn) => [turn.index, turn.prompt, turn.credits, turn.callCount, turn.compactCount]), [
    [1, "修复登录页样式", 3, 1, 1],
    [2, "补充移动端断点", 1, 1, 0],
  ])
  assert.match(turns.result.content[0].text, /共 2 轮，合计 4.00 credits/)
  assert.match(turns.result.content[0].text, /第 1 轮: 修复登录页样式/)
  assert.match(turns.result.content[0].text, /credit_session_detail/)
  const top = await host.rpc("tools/call", { name: "credit_session_turns", arguments: { sessionId: "fx1", sort: "credits" } })
  assert.deepEqual(top.result.structuredContent.turns.map((turn) => turn.index), [1, 2])
  const turnTwo = await host.rpc("tools/call", { name: "credit_session_detail", arguments: { sessionId: "fx1", turn: 2 } })
  assert.equal(turnTwo.result.structuredContent.total, 1)
  assert.equal(turnTwo.result.structuredContent.credits, 1)
  assert.match(turnTwo.result.content[0].text, /仅第 2 轮/)
  const badTurn = await host.rpc("tools/call", { name: "credit_session_detail", arguments: { sessionId: "fx1", turn: "first" } })
  assert.equal(badTurn.result.isError, true)
  assert.match(badTurn.result.content[0].text, /参数 turn 必须是/)
  const missing = await host.rpc("tools/call", { name: "credit_session_turns", arguments: { sessionId: "nope" } })
  assert.equal(missing.result.isError, true)
  assert.match(missing.result.content[0].text, /未找到会话/)
  host.child.kill()
})

test("scope=current 依赖宿主会话上下文", async () => {
  const configDir = createConfigDir()
  const host = startServer(configDir)
  await host.initialize
  const missing = await host.rpc("tools/call", { name: "credit_summary", arguments: { scope: "current" } })
  assert.equal(missing.result.isError, true)
  assert.match(missing.result.content[0].text, /无法确定当前对话/)
  const scoped = await host.rpc("tools/call", { name: "credit_summary", arguments: { scope: "current" } }, { "com.qoder/turnContext.sessionId": "fx1" })
  assert.equal(scoped.result.structuredContent.sessionCount, 1)
  assert.equal(scoped.result.structuredContent.filters.sessionId, "fx1")
  host.child.kill()
})

test("无效参数返回可读的工具错误", async () => {
  const configDir = createConfigDir()
  const host = startServer(configDir)
  await host.initialize
  const badDate = await host.rpc("tools/call", { name: "credit_summary", arguments: { since: "昨天" } })
  assert.equal(badDate.result.isError, true)
  assert.match(badDate.result.content[0].text, /since 无法解析/)
  const badKey = await host.rpc("tools/call", { name: "credit_sessions", arguments: { bogus: 1 } })
  assert.match(badKey.result.content[0].text, /不支持的参数/)
  const missingSession = await host.rpc("tools/call", { name: "credit_session_detail", arguments: { sessionId: "nope" } })
  assert.equal(missingSession.result.isError, true)
  assert.match(missingSession.result.content[0].text, /未找到会话/)
  const badTool = await host.rpc("tools/call", { name: "unknown_tool", arguments: {} })
  assert.equal(badTool.result.isError, true)
  const badResource = await host.rpc("resources/read", { uri: "ui://credit-tracker/other.html" })
  assert.equal(badResource.error.code, -32602)
  const unknownMethod = await host.rpc("prompts/get", {})
  assert.equal(unknownMethod.error.code, -32601)
  host.child.kill()
})
