import { afterEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { SqliteDatabase } from "../src/adapters/persistence/sqlite/database"
import { SqliteTaskRepository } from "../src/adapters/persistence/sqlite/task-repository"
import { SqliteConversationRepository } from "../src/adapters/persistence/sqlite/conversation-repository"
import { createTask } from "../src/domain/task"
import { ConversationPersistenceService } from "../src/application/conversation-persistence"
import type { ConversationMessage } from "../src/domain/conversation"

const directories: string[] = []
const databases: SqliteDatabase[] = []
afterEach(() => {
  vi.useRealTimers()
  for (const database of databases.splice(0)) database.close()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "foreman-conversation-"))
  directories.push(directory)
  const database = new SqliteDatabase(join(directory, "foreman.sqlite"))
  databases.push(database)
  const tasks = new SqliteTaskRepository(database)
  const task = createTask({ title: "Conversation", projectDirectory: directory }, 10, "task-conversation")
  tasks.create({ ...task, sessionID: "ses-conversation", column: "doing", startedAt: 11 })
  return { database, tasks, task: tasks.getById(task.id)!, conversations: new SqliteConversationRepository(database) }
}

const messages: ConversationMessage[] = [
  { id: "user-1", role: "user", text: "Please inspect", createdAt: 10 },
  { id: "assistant-1", role: "assistant", text: "I will inspect.", createdAt: 11, parts: [
    { type: "tool", id: "tool-1", name: "read", status: "completed", input: { filePath: "src/index.ts", apiKey: "secret-value" }, output: "Done", startedAt: 12, finishedAt: 13 },
  ] },
]

describe("Foreman Conversation Store", () => {
  it("persists normalized messages and tool details and reads them without OpenCode", () => {
    const f = fixture()
    const state = f.conversations.saveSnapshot(f.task.id, f.task.sessionID!, messages, 20)
    expect(state).toMatchObject({ status: "persisted", lastCommittedSequence: 1 })
    expect(f.conversations.listForTask(f.task.id)).toMatchObject([
      { id: "user-1", text: "Please inspect" },
      { id: "assistant-1", parts: [{ id: "tool-1", output: "Done", input: { filePath: "src/index.ts", apiKey: "[redacted]" } }] },
    ])
  })

  it("is idempotent and never replaces longer content with an older partial snapshot", () => {
    const f = fixture()
    f.conversations.saveSnapshot(f.task.id, f.task.sessionID!, messages, 20)
    f.conversations.saveSnapshot(f.task.id, f.task.sessionID!, [{ ...messages[1], text: "I will" }], 21)
    f.conversations.saveSnapshot(f.task.id, f.task.sessionID!, messages, 22)
    expect(f.conversations.listForTask(f.task.id)).toHaveLength(2)
    expect(f.conversations.listForTask(f.task.id)[1].text).toBe("I will inspect.")
    expect(f.conversations.stateForTask(f.task.id)?.lastCommittedSequence).toBe(3)
  })

  it("keeps existing order and terminal tool status when reconciling an older partial snapshot", () => {
    const f = fixture()
    f.conversations.saveSnapshot(f.task.id, f.task.sessionID!, messages, 20)
    f.conversations.saveSnapshot(f.task.id, f.task.sessionID!, [{
      ...messages[1], text: "I will", parts: [{ type: "tool", id: "tool-1", name: "read", status: "running", input: { filePath: "src/index.ts" }, startedAt: 12 }],
    }], 21)
    expect(f.conversations.listForTask(f.task.id).map((message) => message.id)).toEqual(["user-1", "assistant-1"])
    expect(f.conversations.listForTask(f.task.id)[1].parts?.[0]).toMatchObject({ id: "tool-1", status: "completed", output: "Done" })
  })

  it("marks prior snapshots as requiring reconciliation after a Foreman restart", () => {
    const f = fixture()
    f.conversations.saveSnapshot(f.task.id, f.task.sessionID!, messages, 20)
    f.conversations.markAllDegraded(30)
    expect(f.conversations.listForTask(f.task.id)).toHaveLength(2)
    expect(f.conversations.stateForTask(f.task.id)).toMatchObject({ status: "degraded", lastCommittedSequence: 1 })
    f.conversations.saveSnapshot(f.task.id, f.task.sessionID!, messages, 40)
    expect(f.conversations.stateForTask(f.task.id)?.status).toBe("persisted")
  })

  it("marks persistence degraded after a failed transcript read and recovers on retry", async () => {
    vi.useFakeTimers()
    const f = fixture()
    const gateway = { readSessionMessages: vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(messages) }
    const service = new ConversationPersistenceService(f.tasks, f.conversations, () => gateway as never)
    service.schedule(f.task.sessionID!)
    await vi.advanceTimersByTimeAsync(180)
    expect(f.conversations.stateForTask(f.task.id)?.status).toBe("degraded")
    await vi.advanceTimersByTimeAsync(300)
    expect(f.conversations.listForTask(f.task.id)).toHaveLength(2)
    expect(f.conversations.stateForTask(f.task.id)?.status).toBe("persisted")
    expect(gateway.readSessionMessages).toHaveBeenCalledTimes(2)
    await service.close()
  })

  it("does not expose hidden reasoning because the canonical gateway message model excludes it", () => {
    const f = fixture()
    f.conversations.saveSnapshot(f.task.id, f.task.sessionID!, messages, 20)
    const serialized = JSON.stringify(f.conversations.listForTask(f.task.id))
    expect(serialized).not.toContain("chain-of-thought")
    expect(serialized).not.toContain("secret-value")
  })

  it("enforces tool and message payload limits and marks truncated content", () => {
    const f = fixture()
    const limited = new SqliteConversationRepository(f.database, { maxToolPayloadBytes: 4_096, maxMessageBytes: 32_768 })
    limited.saveSnapshot(f.task.id, f.task.sessionID!, [{
      id: "large-assistant", role: "assistant", text: "x".repeat(50_000), createdAt: 30,
      parts: [{ type: "tool", id: "large-tool", name: "read", status: "completed", input: { query: "q".repeat(8_000) },
        output: "o".repeat(50_000), startedAt: 31, finishedAt: 32 }],
    }], 40)
    const stored = limited.listForTask(f.task.id)[0]
    expect(stored.truncated).toBe(true)
    expect(stored.text.length).toBeLessThan(50_000)
    expect(stored.parts?.[0]).toMatchObject({ type: "tool", truncated: true })
  })
})
