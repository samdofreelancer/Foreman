import type { ConversationMessage } from "../../../domain/conversation"
import type { ConversationPersistenceState, ConversationRepository } from "../../../application/ports/repositories"
import { SqliteDatabase } from "./database"

type MessageRow = { message_id: string; ordinal: number; message_json: string }

/** Durable, normalized UI read model. Snapshots are merged monotonically so an older
 * or partial OpenCode response cannot erase text already captured by Foreman. */
export class SqliteConversationRepository implements ConversationRepository {
  constructor(private readonly database: SqliteDatabase, private readonly limits: { maxToolPayloadBytes?: number; maxMessageBytes?: number } = {}) {}

  markDegraded(taskId: string, sessionId: string, now: number): void {
    this.assertLinkedSession(taskId, sessionId)
    this.database.connection.prepare(`INSERT INTO conversation_sessions(session_id, task_id, persistence_status, updated_at)
      VALUES (?, ?, 'degraded', ?) ON CONFLICT(session_id) DO UPDATE SET persistence_status='degraded', updated_at=MAX(updated_at, excluded.updated_at)`)
      .run(sessionId, taskId, now)
  }

  markAllDegraded(now: number): void {
    this.database.connection.prepare("UPDATE conversation_sessions SET persistence_status = 'degraded', updated_at = MAX(updated_at, ?)")
      .run(now)
  }

  saveSnapshot(taskId: string, sessionId: string, messages: ConversationMessage[], now: number): ConversationPersistenceState {
    if (!taskId.trim() || !sessionId.trim()) throw new Error("Conversation task and session identity are required")
    if (!Number.isSafeInteger(now) || now < 0) throw new Error("Conversation timestamp is invalid")
    this.assertLinkedSession(taskId, sessionId)
    const safe = messages.slice(0, 20_000).map((message) => sanitizeMessage(message, this.limits))
    return this.database.transaction(() => {
      this.database.connection.prepare(`INSERT INTO conversation_sessions(session_id, task_id, updated_at)
        VALUES (?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET task_id=excluded.task_id, updated_at=MAX(updated_at, excluded.updated_at)`)
        .run(sessionId, taskId, now)
      const existingRows = this.database.connection.prepare("SELECT message_id, ordinal, message_json FROM conversation_messages WHERE session_id = ?")
        .all(sessionId) as MessageRow[]
      const existing = new Map(existingRows.map((row) => [row.message_id, JSON.parse(row.message_json) as ConversationMessage]))
      const existingOrdinals = new Map(existingRows.map((row) => [row.message_id, row.ordinal]))
      const upsert = this.database.connection.prepare(`INSERT INTO conversation_messages(session_id, message_id, ordinal, role, message_json, updated_at)
        VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(session_id, message_id) DO UPDATE SET
        ordinal=excluded.ordinal, role=excluded.role, message_json=excluded.message_json, updated_at=MAX(updated_at, excluded.updated_at)`)
      const incomingIds = new Set<string>()
      const partialSnapshot = existingRows.some((row) => !safe.some((message) => message.id === row.message_id))
      if (!partialSnapshot && existingRows.length) {
        // Move existing ordinals out of the way before applying the canonical full order.
        this.database.connection.prepare("UPDATE conversation_messages SET ordinal = ordinal + 1000000000 WHERE session_id = ?").run(sessionId)
      }
      let nextOrdinal = existingRows.reduce((maximum, row) => Math.max(maximum, row.ordinal), -1) + 1
      for (const [index, message] of safe.entries()) {
        incomingIds.add(message.id)
        const previous = existing.get(message.id)
        const merged = previous ? mergeMessage(previous, message) : message
        const ordinal = partialSnapshot ? existingOrdinals.get(merged.id) ?? nextOrdinal++ : index
        upsert.run(sessionId, merged.id, ordinal, merged.role, JSON.stringify(merged), now)
      }
      const checkpoint = this.database.connection.prepare(`UPDATE conversation_sessions SET
        last_committed_sequence = last_committed_sequence + 1, persistence_status = 'persisted', updated_at = MAX(updated_at, ?)
        WHERE session_id = ?`).run(now, sessionId)
      if (checkpoint.changes !== 1) throw new Error("Conversation session checkpoint could not be committed")
      return this.stateForSession(sessionId)!
    })
  }

  listForTask(taskId: string): ConversationMessage[] {
    const rows = this.database.connection.prepare(`SELECT m.message_json FROM conversation_messages m
      JOIN conversation_sessions s ON s.session_id = m.session_id
      WHERE s.task_id = ? ORDER BY s.updated_at, m.ordinal, m.message_id`).all(taskId) as Array<{ message_json: string }>
    return rows.map((row) => JSON.parse(row.message_json) as ConversationMessage)
  }

  stateForTask(taskId: string): ConversationPersistenceState | undefined {
    const row = this.database.connection.prepare(`SELECT persistence_status, last_committed_sequence, updated_at
      FROM conversation_sessions WHERE task_id = ? ORDER BY updated_at DESC LIMIT 1`).get(taskId) as { persistence_status: ConversationPersistenceState["status"]; last_committed_sequence: number; updated_at: number } | undefined
    return row ? { status: row.persistence_status, lastCommittedSequence: row.last_committed_sequence, updatedAt: row.updated_at } : undefined
  }

  private stateForSession(sessionId: string): ConversationPersistenceState | undefined {
    const row = this.database.connection.prepare(`SELECT persistence_status, last_committed_sequence, updated_at
      FROM conversation_sessions WHERE session_id = ?`).get(sessionId) as { persistence_status: ConversationPersistenceState["status"]; last_committed_sequence: number; updated_at: number } | undefined
    return row ? { status: row.persistence_status, lastCommittedSequence: row.last_committed_sequence, updatedAt: row.updated_at } : undefined
  }

  private assertLinkedSession(taskId: string, sessionId: string): void {
    const row = this.database.connection.prepare("SELECT session_id FROM tasks WHERE id = ?").get(taskId) as { session_id: string | null } | undefined
    if (!row || row.session_id !== sessionId) throw new Error("Conversation session does not belong to the supplied Foreman task")
  }
}

function sanitizeMessage(message: ConversationMessage, limits: { maxToolPayloadBytes?: number; maxMessageBytes?: number }): ConversationMessage {
  if (!message.id.trim() || !["user", "assistant"].includes(message.role)) throw new Error("Conversation message identity is invalid")
  const maxToolPayloadBytes = Math.max(4_096, Math.min(256_000, limits.maxToolPayloadBytes ?? 64_000))
  const maxMessageBytes = Math.max(32_768, Math.min(1_048_576, limits.maxMessageBytes ?? 256_000))
  const text = safeText(message.text, 40_000)
  let truncated = message.text.length > 40_000 || (message.parts?.length ?? 0) > 50
  const parts = (message.parts ?? []).slice(0, 50).map((part) => {
    if (part.type === "text") return { type: "text" as const, text: safeText(part.text, 40_000) }
    const input = part.input ? sanitizeRecord(part.input) : undefined
    const inputJson = input ? JSON.stringify(input) : ""
    const inputLimit = Math.floor(maxToolPayloadBytes / 2)
    const outputLimit = Math.floor(maxToolPayloadBytes / 2)
    const output = part.output ? safeText(part.output, outputLimit) : undefined
    const error = part.error ? safeText(part.error, 4_000) : undefined
    const metadata = part.metadata ? sanitizeRecord(part.metadata) : undefined
    const metadataJson = metadata ? JSON.stringify(metadata) : ""
    const partTruncated = inputJson.length > inputLimit || (part.output?.length ?? 0) > outputLimit
      || (part.error?.length ?? 0) > 4_000 || metadataJson.length > 16_000
    if (partTruncated) truncated = true
    return {
      ...part, id: part.id.slice(0, 200), name: part.name.slice(0, 100),
      ...(input ? { input: inputJson.length > inputLimit ? { truncated: true, preview: inputJson.slice(0, inputLimit) } : input } : {}),
      ...(output ? { output } : {}), ...(error ? { error } : {}),
      ...(metadata && metadataJson.length <= 16_000 ? { metadata } : {}),
      ...(partTruncated ? { truncated: true } : {}),
    }
  })
  let result: ConversationMessage = { ...message, id: message.id.slice(0, 200), text, createdAt: Math.max(0, Math.floor(message.createdAt)), parts,
    ...(message.messageIds ? { messageIds: message.messageIds.slice(0, 200) } : {}),
    ...(message.messageTexts ? { messageTexts: message.messageTexts.slice(0, 200).map((item) => ({ id: item.id.slice(0, 200), text: safeText(item.text, 40_000) })) } : {}),
    ...(truncated ? { truncated: true } : {}) }
  if (Buffer.byteLength(JSON.stringify(result), "utf8") > maxMessageBytes) {
    truncated = true
    result = { ...result, text: result.text.slice(0, 20_000), parts: result.parts?.slice(0, 20).map((part) => part.type === "tool"
      ? { ...part, input: part.input ? { truncated: true, preview: JSON.stringify(part.input).slice(0, 4_000) } : undefined,
        output: part.output?.slice(0, 4_000), error: part.error?.slice(0, 2_000), metadata: undefined, truncated: true }
      : { ...part, text: part.text.slice(0, 4_000) }), truncated: true }
  }
  return result
}

function mergeMessage(previous: ConversationMessage, incoming: ConversationMessage): ConversationMessage {
  const previousText = previous.text ?? ""
  const incomingText = incoming.text ?? ""
  const parts = new Map((previous.parts ?? []).map((part) => [part.type === "tool" ? part.id : `text:${part.text}`, part]))
  for (const part of incoming.parts ?? []) {
    const key = part.type === "tool" ? part.id : `text:${part.text}`
    const existing = parts.get(key)
    parts.set(key, existing?.type === "tool" && part.type === "tool" ? mergeToolPart(existing, part) : part)
  }
  return {
    ...previous, ...incoming,
    text: incomingText.startsWith(previousText) || (!previousText.startsWith(incomingText) && incomingText.length > previousText.length) ? incomingText : previousText,
    parts: [...parts.values()],
    messageIds: [...new Set([...(previous.messageIds ?? []), ...(incoming.messageIds ?? [])])],
  }
}

function mergeToolPart(previous: Extract<NonNullable<ConversationMessage["parts"]>[number], { type: "tool" }>, incoming: Extract<NonNullable<ConversationMessage["parts"]>[number], { type: "tool" }>) {
  const terminal = previous.status === "completed" || previous.status === "error"
  const incomingTerminal = incoming.status === "completed" || incoming.status === "error"
  const keepPreviousState = terminal && !incomingTerminal
  return {
    ...previous, ...incoming,
    status: keepPreviousState ? previous.status : incoming.status,
    input: previous.input ?? incoming.input,
    output: keepPreviousState && previous.output ? previous.output : incoming.output ?? previous.output,
    error: keepPreviousState && previous.error ? previous.error : incoming.error ?? previous.error,
    startedAt: Math.min(previous.startedAt, incoming.startedAt),
    finishedAt: incoming.finishedAt ?? previous.finishedAt,
  }
}

const secretKey = /(authorization|password|passwd|secret|token|api[_-]?key|cookie|private[_-]?key|credential|env)/i
function safeText(value: string, limit: number): string {
  return value.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[redacted private key]")
    .replace(/(bearer\s+)[a-z0-9._~+/-]+=*/gi, "$1[redacted]")
    .replace(/((?:password|passwd|secret|token|api[_-]?key|authorization)\s*[:=]\s*)[^\s,;]+/gi, "$1[redacted]")
    .slice(0, limit)
}
function sanitizeRecord(value: Record<string, unknown>, depth = 0): Record<string, unknown> {
  if (depth > 5) return { omitted: "maximum nesting depth" }
  const result: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value).slice(0, 100)) {
    if (secretKey.test(key)) { result[key] = "[redacted]"; continue }
    if (typeof item === "string") result[key] = safeText(item, 8_000)
    else if (typeof item === "number" || typeof item === "boolean" || item === null) result[key] = item
    else if (Array.isArray(item)) result[key] = item.slice(0, 100).map((entry) => typeof entry === "string" ? safeText(entry, 2_000) : entry && typeof entry === "object" ? sanitizeRecord(entry as Record<string, unknown>, depth + 1) : entry)
    else if (item && typeof item === "object") result[key] = sanitizeRecord(item as Record<string, unknown>, depth + 1)
  }
  return result
}
