import { afterEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { SqliteDatabase } from "../src/adapters/persistence/sqlite/database"
import { SqliteTaskRepository } from "../src/adapters/persistence/sqlite/task-repository"
import { SqliteProjectRepository } from "../src/adapters/persistence/sqlite/project-repository"
import { SqliteActivityRepository } from "../src/adapters/persistence/sqlite/activity-repository"
import { SqliteExecutionEventRepository } from "../src/adapters/persistence/sqlite/execution-event-repository"
import { SqliteConversationRepository } from "../src/adapters/persistence/sqlite/conversation-repository"
import { SqliteInboxReadRepository } from "../src/adapters/persistence/sqlite/inbox-read-repository"
import { ForemanBackupManager } from "../src/adapters/persistence/sqlite/backup-manager"
import { startForemanServer, type ForemanServer } from "../src/server/server"

const directories: string[] = []
const servers: ForemanServer[] = []
const databases: SqliteDatabase[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()))
  for (const database of databases.splice(0)) database.close()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

async function workspace(options: { execution?: unknown; runtime?: unknown; backup?: boolean } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "foreman-api-"))
  directories.push(directory)
  const database = new SqliteDatabase(join(directory, "foreman.sqlite"))
  databases.push(database)
  const tasks = new SqliteTaskRepository(database)
  const conversations = new SqliteConversationRepository(database)
  const backup = options.backup ? new ForemanBackupManager(database) : undefined
  const server = await startForemanServer({ port: 0, logger: false, repositories: {
    tasks,
    projects: new SqliteProjectRepository(database),
    activities: new SqliteActivityRepository(database),
    executionEvents: new SqliteExecutionEventRepository(database),
    conversations,
    inboxReadState: new SqliteInboxReadRepository(database),
  }, execution: options.execution as never, runtime: options.runtime as never, backup })
  servers.push(server)
  const session = await fetch(`${server.url}/api/session`)
  const cookie = session.headers.get("set-cookie")?.split(";")[0] ?? ""
  const { csrfToken } = await session.json() as { csrfToken: string }
  const request = (path: string, method = "GET", body?: unknown) => fetch(`${server.url}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(method === "GET" ? {} : { origin: server.url, cookie, "x-csrf-token": csrfToken }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const upload = (path: string, archive: Buffer) => fetch(`${server.url}${path}`, {
    method: "POST", headers: { origin: server.url, cookie, "x-csrf-token": csrfToken, "content-type": "application/vnd.foreman.backup" }, body: new Uint8Array(archive),
  })
  return { request, upload, tasks, conversations, database }
}

describe("standalone workspace API", () => {
  it("creates tasks, auto-registers projects, updates status, and persists activity", async () => {
    const { request } = await workspace()
    const created = await request("/api/tasks", "POST", {
      title: "  Add API tests  ", description: "Cover task CRUD", projectDirectory: "C:/work/foreman",
    })
    expect(created.status).toBe(201)
    const { task } = await created.json() as { task: { id: string; title: string; column: string } }
    expect(task).toMatchObject({ title: "Add API tests", column: "todo" })
    expect(await (await request("/api/projects")).json()).toMatchObject({
      projects: [{ name: "foreman", directory: "C:/work/foreman" }],
    })
    const moved = await request(`/api/tasks/${task.id}`, "PATCH", { column: "ready" })
    expect(moved.status).toBe(200)
    expect(await moved.json()).toMatchObject({ task: { column: "ready" } })
    expect(await (await request("/api/activity")).json()).toMatchObject({ activities: [
      { type: "task.updated" }, { type: "task.created" },
    ] })
  })

  it("rejects invalid tasks and refuses manual transition into Doing", async () => {
    const { request } = await workspace()
    expect((await request("/api/tasks", "POST", { title: "", projectDirectory: "/work/a" })).status).toBe(400)
    const created = await request("/api/tasks", "POST", { title: "Valid", projectDirectory: "/work/a" })
    const { task } = await created.json() as { task: { id: string } }
    const doing = await request(`/api/tasks/${task.id}`, "PATCH", { column: "doing" })
    expect(doing.status).toBe(400)
    expect(await doing.json()).toMatchObject({ error: { code: "INVALID_TASK_UPDATE" } })
  })

  it("supports task detail and delete without deleting its audit history", async () => {
    const { request } = await workspace()
    const created = await request("/api/tasks", "POST", { title: "Delete me", projectDirectory: "/work/a" })
    const { task } = await created.json() as { task: { id: string } }
    expect((await request(`/api/tasks/${task.id}`)).status).toBe(200)
    expect((await request(`/api/tasks/${task.id}`, "DELETE")).status).toBe(204)
    expect((await request(`/api/tasks/${task.id}`)).status).toBe(404)
    expect(await (await request("/api/activity")).json()).toMatchObject({ activities: [
      { type: "task.deleted" }, { type: "task.created" },
    ] })
  })

  it("creates and updates manual projects with validated absolute directories", async () => {
    const { request } = await workspace()
    expect((await request("/api/projects", "POST", { name: "Bad path", directory: "relative/path" })).status).toBe(400)
    const created = await request("/api/projects", "POST", { name: "Tools", directory: "/work/tools" })
    expect(created.status).toBe(201)
    const { project } = await created.json() as { project: { id: string } }
    const updated = await request(`/api/projects/${project.id}`, "PATCH", { name: "Developer Tools" })
    expect(updated.status).toBe(200)
    expect(await updated.json()).toMatchObject({ project: { name: "Developer Tools", directory: "/work/tools" } })
  })

  it("browses folders through the authenticated Windows host agent without exposing its token", async () => {
    const { request } = await workspace()
    vi.stubEnv("FOREMAN_HOST_AGENT_TOKEN", "a".repeat(64))
    const originalFetch = globalThis.fetch
    const hostFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith("/filesystem/roots")) {
        expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${"a".repeat(64)}`)
        return new Response(JSON.stringify({ directories: [{ name: "C:\\", path: "C:\\" }] }), { status: 200 })
      }
      return new Response(JSON.stringify({ path: "C:\\work", parent: "C:\\", directories: [{ name: "foreman", path: "C:\\work\\foreman" }] }), { status: 200 })
    })
    vi.stubGlobal("fetch", ((input: RequestInfo | URL, init?: RequestInit) => String(input).includes("host.docker.internal:4320") ? hostFetch(input, init) : originalFetch(input, init)) as typeof fetch)
    try {
      const roots = await request("/api/filesystem/directories")
      expect(roots.status).toBe(200)
      expect(await roots.json()).toEqual({ directories: [{ name: "C:\\", path: "C:\\" }] })
      const children = await request("/api/filesystem/directories?path=C%3A%5C%5Cwork")
      expect(children.status).toBe(200)
      expect(await children.json()).toMatchObject({ path: "C:\\work", directories: [{ path: "C:\\work\\foreman" }] })
      expect(hostFetch).toHaveBeenCalledTimes(2)
    } finally { vi.unstubAllGlobals(); vi.unstubAllEnvs() }
  })

  it("opens the Windows native folder picker through the host agent and preserves cancellation", async () => {
    const { request } = await workspace()
    vi.stubEnv("FOREMAN_HOST_AGENT_TOKEN", "b".repeat(64))
    const originalFetch = globalThis.fetch
    let cancel = false
    const hostFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toContain("/filesystem/pick?path=C%3A%5C%5Cwork")
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${"b".repeat(64)}`)
      return cancel ? new Response(null, { status: 204 }) : new Response(JSON.stringify({ path: "C:\\work\\foreman" }), { status: 200 })
    })
    vi.stubGlobal("fetch", ((input: RequestInfo | URL, init?: RequestInit) => String(input).includes("host.docker.internal:4320") ? hostFetch(input, init) : originalFetch(input, init)) as typeof fetch)
    try {
      const selected = await request("/api/filesystem/pick-folder?path=C%3A%5C%5Cwork")
      expect(selected.status).toBe(200)
      expect(await selected.json()).toEqual({ path: "C:\\work\\foreman" })
      cancel = true
      const cancelled = await request("/api/filesystem/pick-folder?path=C%3A%5C%5Cwork")
      expect(cancelled.status).toBe(204)
      expect(hostFetch).toHaveBeenCalledTimes(2)
    } finally { vi.unstubAllGlobals(); vi.unstubAllEnvs() }
  })

  it("exposes runtime connection and explicit task execution routes behind same-origin CSRF", async () => {
    let runtimeStatus: Record<string, unknown> = { status: "disconnected" }
    let savedDefaultModel: { providerID: string; id: string } | undefined
    const runtime = {
      get status() { return runtimeStatus },
      get defaultModel() { return savedDefaultModel },
      listModels: vi.fn(async () => ({ models: [{ providerID: "opencode", providerName: "OpenCode", id: "seaglass-alpha-free", name: "Seaglass Alpha Free" }], openCodeDefaultModel: { providerID: "opencode", id: "seaglass-alpha-free" } })),
      setDefaultModel: vi.fn(async (model?: { providerID: string; id: string }) => { savedDefaultModel = model }),
      connect: vi.fn(async () => { runtimeStatus = { status: "connected", mode: "managed", version: "2.4.2" }; return runtimeStatus }),
      disconnect: vi.fn(async () => { runtimeStatus = { status: "disconnected" } }),
      close: vi.fn(async () => undefined),
    }
    const execution = {
      start: vi.fn(async () => ({ kind: "started", sessionId: "ses-1" })),
      resendInitialPrompt: vi.fn(async () => ({ kind: "resent", sessionId: "ses-1" })),
      followUp: vi.fn(async (_id: string, text: string) => ({ kind: "followed-up", sessionId: "ses-1", text })),
    }
    const { request } = await workspace({ runtime, execution })
    expect(await (await request("/api/runtime")).json()).toMatchObject({ runtime: { status: "disconnected" } })
    expect((await request("/api/runtime/connect", "POST", { mode: "managed", executable: "opencode" })).status).toBe(200)
    expect(runtime.connect).toHaveBeenCalledWith({ mode: "managed", executable: "opencode" })
    expect(await (await request("/api/runtime/models")).json()).toMatchObject({ models: [{ id: "seaglass-alpha-free" }] })
    expect((await request("/api/runtime/model-settings", "PUT", { defaultModel: { providerID: "opencode", id: "seaglass-alpha-free" } })).status).toBe(200)
    expect(savedDefaultModel).toEqual({ providerID: "opencode", id: "seaglass-alpha-free" })
    expect((await request("/api/runtime/model-settings", "PUT", { defaultModel: { providerID: "opencode" } })).status).toBe(400)
    expect((await request("/api/runtime/model-settings", "PUT", { defaultModel: null })).status).toBe(200)
    expect(savedDefaultModel).toBeUndefined()
    const created = await request("/api/tasks", "POST", { title: "Execute", projectDirectory: "/work/a" })
    const { task } = await created.json() as { task: { id: string } }
    await request(`/api/tasks/${task.id}`, "PATCH", { model: { providerID: "anthropic", id: "claude-sonnet" } })
    expect((await (await request("/api/tasks")).json()).tasks[0].model).toEqual({ providerID: "anthropic", id: "claude-sonnet" })
    await request(`/api/tasks/${task.id}`, "PATCH", { model: null })
    expect((await (await request("/api/tasks")).json()).tasks[0].model).toBeUndefined()
    await request(`/api/tasks/${task.id}`, "PATCH", { column: "ready" })
    expect(await (await request(`/api/tasks/${task.id}/start`, "POST", {})).json()).toMatchObject({ result: { kind: "started", sessionId: "ses-1" } })
    expect(await (await request(`/api/tasks/${task.id}/resend`, "POST", {})).json()).toMatchObject({ result: { kind: "resent" } })
    expect(await (await request(`/api/tasks/${task.id}/follow-up`, "POST", { text: "Continue" })).json()).toMatchObject({ result: { kind: "followed-up", text: "Continue" } })
    expect(execution.followUp).toHaveBeenCalledWith(task.id, "Continue", undefined)
    expect((await request(`/api/tasks/${task.id}/follow-up`, "POST", { text: "Retry", model: { providerID: "anthropic", id: "claude-sonnet" } })).status).toBe(200)
    expect(execution.followUp).toHaveBeenLastCalledWith(task.id, "Retry", { providerID: "anthropic", id: "claude-sonnet" })
    expect((await request(`/api/tasks/${task.id}/follow-up`, "POST", { text: "Bad model", model: { providerID: "anthropic" } })).status).toBe(400)
    expect((await request(`/api/tasks/${task.id}/follow-up`, "POST", {})).status).toBe(400)
    expect((await request("/api/runtime/disconnect", "POST")).status).toBe(200)
    expect(runtime.disconnect).toHaveBeenCalledTimes(1)
  })

  it("reads Foreman conversation history when OpenCode is disconnected", async () => {
    const gateway = {
      readSessionMessages: vi.fn(async (sessionId: string) => [
        { id: "msg-user", role: "user", text: "Verify SQLite migrations", createdAt: 100 },
        { id: "msg-assistant", role: "assistant", text: "All migration checks passed.", createdAt: 200 },
      ]),
    }
    const runtime = { status: { status: "disconnected" }, get activeGateway() { return undefined }, close: vi.fn(async () => undefined) }
    const { request, tasks, conversations, database } = await workspace({ runtime })
    const created = await request("/api/tasks", "POST", { title: "Verify SQLite migrations", projectDirectory: "/work/foreman" })
    const { task } = await created.json() as { task: { id: string } }
    const now = Date.now()
    tasks.update({ ...tasks.getById(task.id)!, column: "ready", updatedAt: now })
    expect(tasks.claimStart(task.id, "claim-message-history", now + 1)).toBe(true)
    expect(tasks.claimSession(task.id, "ses-message-history", now + 2, "claim-message-history")).toBe(true)
    conversations.saveSnapshot(task.id, "ses-message-history", [
      { id: "msg-user", role: "user", text: "Verify SQLite migrations", createdAt: 100 },
      { id: "msg-assistant", role: "assistant", text: "All migration checks passed.", createdAt: 200 },
    ], now + 3)

    const detail = await request(`/api/tasks/${task.id}`)
    expect(await detail.json()).toMatchObject({ messages: [
      { id: "msg-user", role: "user", text: "Verify SQLite migrations" },
      { id: "msg-assistant", role: "assistant", text: "All migration checks passed." },
    ] })
    database.connection.prepare(`INSERT INTO execution_events (id, task_id, session_id, assistant_message_id, tool_call_id, type, tool_name, detail, attempt, occurred_at)
      VALUES ('event-api', ?, 'ses-message-history', 'msg-assistant', 'tool-read', 'session.tool.input.started', 'read', 'filePath: src/index.ts', NULL, 250)`).run(task.id)
    expect(await (await request(`/api/tasks/${task.id}`)).json()).toMatchObject({ executionEvents: [
      { id: "event-api", taskId: task.id, sessionId: "ses-message-history", toolName: "read", detail: "filePath: src/index.ts", occurredAt: 250 },
    ] })
    expect(gateway.readSessionMessages).not.toHaveBeenCalled()
  })

  it("streams only the linked OpenCode session progress to the task event stream", async () => {
    let publish: ((event: { type: string; properties?: Record<string, unknown> }) => void) | undefined
    const runtime = {
      status: { status: "connected" },
      subscribeEvents: (listener: typeof publish extends ((event: infer E) => void) | undefined ? (event: E) => void : never) => {
        publish = listener
        return () => { publish = undefined }
      },
      close: vi.fn(async () => undefined),
    }
    const { request, tasks } = await workspace({ runtime })
    const created = await request("/api/tasks", "POST", { title: "Stream progress", projectDirectory: "/work/stream" })
    const { task } = await created.json() as { task: { id: string } }
    tasks.update({ ...tasks.getById(task.id)!, column: "ready", updatedAt: Date.now() })
    expect(tasks.claimStart(task.id, "claim-stream", Date.now())).toBe(true)
    expect(tasks.claimSession(task.id, "ses-stream", Date.now() + 1, "claim-stream")).toBe(true)

    const controller = new AbortController()
    const response = await fetch(`${new URL(`/api/tasks/${task.id}/events`, (await request("/api/health")).url)}`, { signal: controller.signal })
    expect(response.headers.get("content-type")).toContain("text/event-stream")
    const reader = response.body!.getReader()
    const ready = await reader.read()
    expect(new TextDecoder().decode(ready.value)).toContain("event: ready")
    publish?.({ type: "session.text.delta", properties: { sessionID: "ses-stream", assistantMessageID: "msg-1", delta: "Hello" } })
    const progress = await reader.read()
    const payload = new TextDecoder().decode(progress.value)
    expect(payload).toContain("event: progress")
    expect(payload).toContain("Hello")
    publish?.({ type: "session.text.delta", properties: { sessionID: "ses-other", assistantMessageID: "msg-2", delta: "Do not leak" } })
    await reader.cancel()
    controller.abort()
  })

  it("discovers projects from a connected runtime and imports only a currently advertised directory", async () => {
    const gateway = { listProjects: vi.fn(async () => [
      { directory: "/work/alpha", name: "Alpha" }, { directory: "/work/beta", name: "Beta" },
    ]) }
    const runtime = { get status() { return { status: "connected", version: "2.4.2", mode: "external" } }, get activeGateway() { return gateway }, close: vi.fn(async () => undefined) }
    const { request } = await workspace({ runtime })
    expect(await (await request("/api/projects/discover")).json()).toEqual({ projects: [
      { directory: "/work/alpha", name: "Alpha" }, { directory: "/work/beta", name: "Beta" },
    ] })
    const imported = await request("/api/projects/import", "POST", { directory: "/work/alpha" })
    expect(imported.status).toBe(201)
    expect(await imported.json()).toMatchObject({ imported: true, project: { name: "Alpha", directory: "/work/alpha" } })
    expect((await request("/api/projects/import", "POST", { directory: "/work/not-advertised" })).status).toBe(404)
    expect((await request("/api/projects/import", "POST", { directory: "/work/alpha" })).status).toBe(200)
  })

  it("requires explicit user confirmation before clearing an uncertain start claim", async () => {
    const { request, tasks } = await workspace()
    const created = await request("/api/tasks", "POST", { title: "Recover start", projectDirectory: "/work/recover" })
    const { task } = await created.json() as { task: { id: string } }
    await request(`/api/tasks/${task.id}`, "PATCH", { column: "ready" })
    expect(tasks.claimStart(task.id, "claim-uncertain", Date.now())).toBe(true)
    expect((await request(`/api/tasks/${task.id}/recover-start`, "POST", {})).status).toBe(400)
    const recovered = await request(`/api/tasks/${task.id}/recover-start`, "POST", { confirmedNoSession: true })
    expect(recovered.status).toBe(200)
    const recoveredPayload = await recovered.json() as { task: Record<string, unknown> }
    expect(recoveredPayload.task.id).toBe(task.id)
    expect(recoveredPayload.task).not.toHaveProperty("startPending")
    const activityPayload = await (await request("/api/activity")).json() as { activities: Array<{ type: string }> }
    expect(activityPayload.activities[0]?.type).toBe("task.execution.start-claim-cleared")
  })

  it("refuses to delete a task after an OpenCode session has been linked", async () => {
    const { request, tasks } = await workspace()
    const created = await request("/api/tasks", "POST", { title: "Linked task", projectDirectory: "/work/linked" })
    const { task } = await created.json() as { task: { id: string } }
    await request(`/api/tasks/${task.id}`, "PATCH", { column: "ready" })
    expect(tasks.claimStart(task.id, "claim-linked", Date.now())).toBe(true)
    expect(tasks.claimSession(task.id, "ses-linked", Date.now() + 1, "claim-linked")).toBe(true)
    expect((await request(`/api/tasks/${task.id}`, "DELETE")).status).toBe(409)
    expect(tasks.getById(task.id)?.sessionID).toBe("ses-linked")
  })

  it("aggregates Inbox attention and only replies after an explicit same-origin action", async () => {
    const gateway = {
      listPendingPermissions: vi.fn(async (sessionId: string) => [{ id: "perm-api", sessionId, title: "write file" }]),
      listPendingQuestions: vi.fn(async (sessionId: string) => [{ id: "form-api", sessionId, questions: [{ question: "Continue?" }] }]),
      replyPermission: vi.fn(async () => undefined),
      replyQuestion: vi.fn(async () => undefined),
    }
    const runtime = { status: { status: "connected" }, get activeGateway() { return gateway }, close: vi.fn(async () => undefined) }
    const { request, tasks } = await workspace({ runtime })
    const created = await request("/api/tasks", "POST", { title: "Inbox task", projectDirectory: "/work/inbox" })
    const { task } = await created.json() as { task: { id: string } }
    tasks.update({ ...tasks.getById(task.id)!, column: "ready", updatedAt: Date.now() })
    expect(tasks.claimStart(task.id, "claim-inbox", Date.now())).toBe(true)
    expect(tasks.claimSession(task.id, "session-inbox", Date.now() + 1, "claim-inbox")).toBe(true)

    const inbox = await request("/api/inbox")
    expect(await inbox.json()).toMatchObject({ items: [
      { id: "permission:perm-api", kind: "permission", task: { id: task.id }, permission: { id: "perm-api" } },
      { id: "question:form-api", kind: "question", task: { id: task.id }, question: { id: "form-api" } },
    ], unreadCount: 2 })
    expect((await request("/api/inbox/permission%3Aperm-api/read", "POST")).status).toBe(200)
    const afterRead = await (await request("/api/inbox")).json() as { unreadCount: number; items: Array<{ id: string; readAt?: number }> }
    expect(afterRead.unreadCount).toBe(1)
    expect(afterRead.items.find((item) => item.id === "permission:perm-api")?.readAt).toEqual(expect.any(Number))
    expect(gateway.replyPermission).not.toHaveBeenCalled()
    expect((await request("/api/inbox/permissions/perm-api/reply", "POST", { response: "once" })).status).toBe(200)
    expect(gateway.replyPermission).toHaveBeenCalledWith({ permissionId: "perm-api", response: "once" })
    expect((await request("/api/inbox/questions/form-api/reply", "POST", { answers: [["yes"]] })).status).toBe(200)
    expect(gateway.replyQuestion).toHaveBeenCalledWith({ requestId: "form-api", answers: [["yes"]] })
    expect((await request("/api/inbox/permissions/perm-api/reply", "POST", { response: "approve-all" })).status).toBe(400)
  })

  it("exports a backup, previews restore, and replaces data only after explicit confirmation", async () => {
    const source = await workspace({ backup: true })
    await source.request("/api/tasks", "POST", { title: "From archive", projectDirectory: "/work/archive" })
    const exported = await source.request("/api/backup")
    expect(exported.status).toBe(200)
    expect(exported.headers.get("content-type")).toContain("application/vnd.foreman.backup")
    const archive = Buffer.from(await exported.arrayBuffer())

    const target = await workspace({ backup: true })
    await target.request("/api/tasks", "POST", { title: "Current data", projectDirectory: "/work/current" })
    const previewResponse = await target.upload("/api/backup/preview", archive)
    expect(previewResponse.status).toBe(200)
    const { preview } = await previewResponse.json() as { preview: { token: string; counts: { tasks: number } } }
    expect(preview.counts.tasks).toBe(1)
    expect((await target.request("/api/tasks")).status).toBe(200)
    const restored = await target.request("/api/backup/restore", "POST", { token: preview.token })
    expect(restored.status).toBe(200)
    expect(await target.request("/api/tasks").then((response) => response.json())).toMatchObject({ tasks: [{ title: "From archive" }] })
  })

  it("blocks restore while OpenCode is connected", async () => {
    const runtime = { status: { status: "connected" }, close: vi.fn(async () => undefined) }
    const source = await workspace({ backup: true })
    const archive = Buffer.from(await (await source.request("/api/backup")).arrayBuffer())
    const target = await workspace({ backup: true, runtime })
    const { preview } = await (await target.upload("/api/backup/preview", archive)).json() as { preview: { token: string } }
    const restored = await target.request("/api/backup/restore", "POST", { token: preview.token })
    expect(restored.status).toBe(409)
    expect(await restored.json()).toMatchObject({ error: { code: "RUNTIME_MUST_BE_DISCONNECTED" } })
  })
})
