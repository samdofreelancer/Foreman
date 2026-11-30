import { describe, expect, it, vi } from "vitest"
import type { TaskRepository, ActivityRepository } from "../src/application/ports/repositories"
import type { OpenCodeGateway } from "../src/application/ports/opencode-gateway"
import { TaskExecutionService } from "../src/application/task-execution"
import { RuntimeConnection } from "../src/adapters/opencode/runtime-connection"
import { MemorySecretStore } from "../src/adapters/opencode/secret-store"
import { ForemanRuntimeController, persistRuntimeExecutionEvent } from "../src/server/runtime-controller"

function fixture() {
  const tasks = { list: () => [], getById: () => undefined } as unknown as TaskRepository
  const activities = { append: vi.fn() } as unknown as ActivityRepository
  const executionEvents = { append: vi.fn(), listForTask: vi.fn(() => []) }
  const execution = new TaskExecutionService({ tasks, activities, transaction: (operation) => operation(), gateway: () => undefined })
  const gateway: OpenCodeGateway = {
    health: vi.fn(async () => ({ connected: true, version: "2.4.2" })),
    listProjects: vi.fn(async () => []),
    listModels: vi.fn(async () => [{ providerID: "opencode", providerName: "OpenCode", id: "seaglass-alpha-free", name: "Seaglass Alpha Free" }]),
    defaultModel: vi.fn(async () => ({ providerID: "opencode", id: "seaglass-alpha-free" })),
    createSession: vi.fn(async () => ({ id: "ses-1" })),
    sendPrompt: vi.fn(async () => undefined), sendFollowUp: vi.fn(async () => undefined), interrupt: vi.fn(async () => undefined),
    readSession: vi.fn(async () => undefined), listPendingPermissions: vi.fn(async () => []), replyPermission: vi.fn(async () => undefined),
    listPendingQuestions: vi.fn(async () => []), replyQuestion: vi.fn(async () => undefined),
    subscribeEvents: (signal) => ({
      async *[Symbol.asyncIterator]() {
        await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }))
      },
    }),
  }
  const managed = { start: vi.fn(async () => "http://127.0.0.1:4096"), stop: vi.fn(async () => undefined), url: "http://127.0.0.1:4096" }
  const secrets = new MemorySecretStore()
  const settings = { value: undefined as import("../src/application/ports/repositories").RuntimeConnectionSettings | undefined,
    get() { return this.value }, save(value: import("../src/application/ports/repositories").RuntimeConnectionSettings) { this.value = value } }
  const modelSettings = { value: undefined as { providerID: string; id: string } | undefined,
    getDefaultModel() { return this.value }, saveDefaultModel(value: { providerID: string; id: string } | undefined) { this.value = value } }
  const connection = new RuntimeConnection(secrets, { managed, createGateway: () => gateway })
  const controller = new ForemanRuntimeController(tasks, execution, { connection, secrets, settings, modelSettings, executionEvents })
  return { controller, gateway, managed, settings, modelSettings, secrets, executionEvents }
}

describe("ForemanRuntimeController", () => {
  it("connects a managed OpenCode 2.4.x runtime, supervises it, and stops only its owned process", async () => {
    const f = fixture()
    await expect(f.controller.connect({ mode: "managed" })).resolves.toMatchObject({ status: "connected", version: "2.4.2", mode: "managed", sessionBaseUrl: "http://127.0.0.1:4096/server/aHR0cDovLzEyNy4wLjAuMTo0MDk2/session" })
    expect(f.controller.activeGateway).toBe(f.gateway)
    await f.controller.disconnect()
    expect(f.managed.stop).toHaveBeenCalledTimes(1)
    expect(f.controller.status).toMatchObject({ status: "disconnected" })
  })

  it("discovers runtime models and validates a persisted Foreman default model", async () => {
    const f = fixture()
    await f.controller.connect({ mode: "managed" })
    await expect(f.controller.listModels()).resolves.toMatchObject({
      models: [{ providerID: "opencode", id: "seaglass-alpha-free", name: "Seaglass Alpha Free" }],
      openCodeDefaultModel: { providerID: "opencode", id: "seaglass-alpha-free" },
    })
    await f.controller.setDefaultModel({ providerID: "opencode", id: "seaglass-alpha-free" })
    expect(f.controller.defaultModel).toEqual({ providerID: "opencode", id: "seaglass-alpha-free" })
    await expect(f.controller.setDefaultModel({ providerID: "missing", id: "model" })).rejects.toThrow(/not available/i)
    await f.controller.setDefaultModel(undefined)
    expect(f.controller.defaultModel).toBeUndefined()
    await f.controller.disconnect()
  })

  it("persists safe execution events for linked task sessions without depending on an SSE subscriber", async () => {
    const f = fixture()
    await f.controller.connect({ mode: "managed" })
    const event = { type: "session.tool.input.started", properties: { sessionID: "ses-1", assistantMessageID: "msg-1", id: "tool-1", name: "read", detail: "filePath: src/index.ts" } }
    // Exercise the runtime event processor directly; the repository is backend-owned, not browser-owned.
    const linkedTasks = { list: () => [{ id: "task-1", sessionID: "ses-1" }] } as unknown as TaskRepository
    persistRuntimeExecutionEvent(linkedTasks, f.executionEvents, event, 123)
    expect(f.executionEvents.append).toHaveBeenCalledWith(expect.objectContaining({
      taskId: "task-1", sessionId: "ses-1", assistantMessageId: "msg-1", toolCallId: "tool-1",
      type: "session.tool.input.started", toolName: "read", detail: "filePath: src/index.ts",
    }))
    const before = f.executionEvents.append.mock.calls.length
    persistRuntimeExecutionEvent(linkedTasks, f.executionEvents, { type: "session.text.delta", properties: { sessionID: "ses-1", delta: "private response" } }, 124)
    expect(f.executionEvents.append).toHaveBeenCalledTimes(before)
    await f.controller.disconnect()
  })

  it("connects external mode without taking ownership or stopping the external server", async () => {
    const f = fixture()
    await expect(f.controller.connect({ mode: "external", endpoint: "http://127.0.0.1:4096", password: "temporary" }))
      .resolves.toMatchObject({ status: "connected", mode: "external" })
    await f.controller.disconnect()
    expect(f.managed.stop).not.toHaveBeenCalled()
    expect(f.controller.activeGateway).toBeUndefined()
  })

  it("persists safe managed settings and can explicitly restart its owned child", async () => {
    const f = fixture()
    await f.controller.connect({ mode: "managed", executable: "C:/tools/opencode-2.4.2.exe" })
    expect(f.settings.get()).toMatchObject({ mode: "managed", executable: "C:/tools/opencode-2.4.2.exe", autoConnect: true, credentialRequired: false })
    await f.controller.reconnect()
    expect(f.managed.start).toHaveBeenCalledTimes(2)
    expect(f.managed.stop).toHaveBeenCalledTimes(1)
    await f.controller.disconnect()
    expect(f.settings.get()).toMatchObject({ autoConnect: false })
  })

  it("never persists an external password when only process-memory secret storage is available", async () => {
    const f = fixture()
    await f.controller.connect({ mode: "external", endpoint: "http://127.0.0.1:4096", username: "dev", password: "top-secret" })
    expect(f.settings.get()).toMatchObject({ mode: "external", endpoint: "http://127.0.0.1:4096", username: "dev", credentialRequired: true, autoConnect: false })
    expect(JSON.stringify(f.settings.get())).not.toContain("top-secret")
    await f.controller.disconnect()
    expect(f.secrets.storageMode).toBe("process-memory")
  })

  it("keeps OS-vault references out of the browser-facing settings view", async () => {
    const f = fixture()
    Object.defineProperty(f.secrets, "storageMode", { value: "os-vault" })
    await f.controller.connect({ mode: "external", endpoint: "https://opencode.example.test", username: "dev", password: "vault-secret" })
    expect(f.settings.get()).toMatchObject({ secretRef: expect.any(String), credentialRequired: false, autoConnect: true })
    expect(f.controller.settings).not.toHaveProperty("secretRef")
    expect(JSON.stringify(f.controller.settings)).not.toContain("vault-secret")
  })

  it("restores saved managed connections on startup but leaves password-protected memory-only connections for re-entry", async () => {
    const managed = fixture()
    managed.settings.save({ mode: "managed", executable: "opencode-2.4.2", credentialRequired: false, autoConnect: true, updatedAt: 1 })
    await managed.controller.restore()
    await vi.waitFor(() => expect(managed.controller.status.status).toBe("connected"))
    expect(managed.controller.status.status).toBe("connected")
    expect(managed.managed.start).toHaveBeenCalledTimes(1)

    const external = fixture()
    external.settings.save({ mode: "external", endpoint: "http://127.0.0.1:4096", credentialRequired: true, autoConnect: false, updatedAt: 1 })
    await external.controller.restore()
    expect(external.controller.status.status).toBe("disconnected")
    expect("reason" in external.controller.status ? external.controller.status.reason : undefined).toBeUndefined()
    expect(external.managed.start).not.toHaveBeenCalled()
  })

  it("retries a transient startup failure with one managed process attempt at a time", async () => {
    const f = fixture()
    f.settings.save({ mode: "managed", executable: "opencode-2.4.2", credentialRequired: false, autoConnect: true, updatedAt: 1 })
    f.managed.start.mockRejectedValueOnce(new Error("Windows Host Agent is temporarily unavailable"))

    await f.controller.restore()
    expect(f.controller.status.status).toBe("connecting")
    await vi.waitFor(() => expect(f.controller.status.status).toBe("connected"), { timeout: 4_000 })
    expect(f.managed.start).toHaveBeenCalledTimes(2)
  })

  it("does not retry a permanent unsupported OpenCode version during startup", async () => {
    const f = fixture()
    f.settings.save({ mode: "managed", executable: "opencode-1.x", credentialRequired: false, autoConnect: true, updatedAt: 1 })
    f.gateway.health = vi.fn(async () => ({ connected: false, version: "1.19.6", reason: "Unsupported OpenCode version" }))

    await f.controller.restore()
    await vi.waitFor(() => expect(f.controller.status.status).toBe("disconnected"))

    expect(f.managed.start).toHaveBeenCalledTimes(1)
    expect(f.controller.status).toMatchObject({ status: "disconnected", reason: "Unsupported OpenCode version" })
  })

  it("cancels pending startup retries when the user explicitly disconnects", async () => {
    const f = fixture()
    f.settings.save({ mode: "managed", executable: "opencode-2.4.2", credentialRequired: false, autoConnect: true, updatedAt: 1 })
    f.managed.start.mockRejectedValue(new Error("Windows Host Agent is temporarily unavailable"))

    await f.controller.restore()
    await vi.waitFor(() => expect(f.managed.start).toHaveBeenCalledTimes(1))
    await f.controller.disconnect()
    await new Promise((resolve) => setTimeout(resolve, 1_100))

    expect(f.managed.start).toHaveBeenCalledTimes(1)
    expect(f.settings.get()).toMatchObject({ autoConnect: false })
    expect(f.controller.status.status).toBe("disconnected")
  })

  it("does not let an in-flight startup restore re-enable auto-connect after explicit disconnect", async () => {
    const f = fixture()
    f.settings.save({ mode: "managed", executable: "opencode-2.4.2", credentialRequired: false, autoConnect: true, updatedAt: 1 })
    let finishStart!: (endpoint: string) => void
    f.managed.start.mockImplementation(() => new Promise((resolve) => { finishStart = resolve }))

    await f.controller.restore()
    await vi.waitFor(() => expect(f.managed.start).toHaveBeenCalledTimes(1))
    await f.controller.disconnect()
    finishStart("http://127.0.0.1:4096")
    await vi.waitFor(() => expect(f.managed.stop).toHaveBeenCalled())

    expect(f.settings.get()).toMatchObject({ autoConnect: false })
    expect(f.controller.status.status).toBe("disconnected")
  })

  it("preserves auto-connect settings on application shutdown while explicit disconnect disables them", async () => {
    const f = fixture()
    await f.controller.connect({ mode: "managed", executable: "opencode-2.4.2" })
    await f.controller.close()
    expect(f.settings.get()).toMatchObject({ autoConnect: true })
    expect(f.managed.stop).toHaveBeenCalledTimes(1)

    await f.controller.restore()
    await vi.waitFor(() => expect(f.controller.status.status).toBe("connected"))
    expect(f.controller.status.status).toBe("connected")
    await f.controller.disconnect()
    expect(f.settings.get()).toMatchObject({ autoConnect: false })
  })

  it("rejects an unsupported runtime version and releases only the managed child it started", async () => {
    const f = fixture()
    f.gateway.health = vi.fn(async () => ({ connected: false, version: "1.19.6", reason: "OpenCode 1.19.6 is not supported; Foreman requires 2.4.x" }))
    await expect(f.controller.connect({ mode: "managed" })).rejects.toThrow("requires 2.4.x")
    expect(f.managed.stop).toHaveBeenCalledTimes(1)
    expect(f.controller.status.status).toBe("disconnected")
    expect(f.settings.get()).toBeUndefined()
  })
})
