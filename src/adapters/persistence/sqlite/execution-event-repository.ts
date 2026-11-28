import type { ExecutionEvent, ExecutionEventRepository } from "../../../application/ports/repositories"
import { SqliteDatabase } from "./database"

type ExecutionEventRow = {
  id: string; task_id: string; session_id: string; assistant_message_id: string | null
  tool_call_id: string | null; type: string; tool_name: string | null; detail: string | null
  attempt: number | null; occurred_at: number
}

export class SqliteExecutionEventRepository implements ExecutionEventRepository {
  constructor(private readonly database: SqliteDatabase) {}

  append(event: ExecutionEvent): void {
    const safe = validateExecutionEvent(event)
    if (safe.toolCallId && (!safe.toolName || !safe.detail)) {
      const previous = this.database.connection.prepare(`SELECT tool_name, detail FROM execution_events
        WHERE task_id = ? AND session_id = ? AND tool_call_id = ? AND type = 'session.tool.input.started'
        ORDER BY occurred_at DESC LIMIT 1`).get(safe.taskId, safe.sessionId, safe.toolCallId) as { tool_name: string | null; detail: string | null } | undefined
      if (previous) {
        if (!safe.toolName && previous.tool_name) safe.toolName = previous.tool_name
        if (!safe.detail && previous.detail) safe.detail = previous.detail
      }
    }
    this.database.connection.prepare(`INSERT INTO execution_events
      (id, task_id, session_id, assistant_message_id, tool_call_id, type, tool_name, detail, attempt, occurred_at)
      VALUES (@id, @taskId, @sessionId, @assistantMessageId, @toolCallId, @type, @toolName, @detail, @attempt, @occurredAt)`)
      .run({ id: safe.id, taskId: safe.taskId, sessionId: safe.sessionId,
        assistantMessageId: safe.assistantMessageId ?? null, toolCallId: safe.toolCallId ?? null,
        type: safe.type, toolName: safe.toolName ?? null, detail: safe.detail ?? null,
        attempt: safe.attempt ?? null, occurredAt: safe.occurredAt })
  }

  listForTask(taskId: string): ExecutionEvent[] {
    return (this.database.connection.prepare("SELECT * FROM execution_events WHERE task_id = ? ORDER BY occurred_at, id").all(taskId) as ExecutionEventRow[]).map((row) => ({
      id: row.id, taskId: row.task_id, sessionId: row.session_id,
      ...(row.assistant_message_id ? { assistantMessageId: row.assistant_message_id } : {}),
      ...(row.tool_call_id ? { toolCallId: row.tool_call_id } : {}),
      type: row.type, ...(row.tool_name ? { toolName: row.tool_name } : {}),
      ...(row.detail ? { detail: row.detail } : {}), ...(row.attempt === null ? {} : { attempt: row.attempt }),
      occurredAt: row.occurred_at,
    }))
  }
}

function validateExecutionEvent(event: ExecutionEvent): ExecutionEvent {
  if (!event.id.trim() || !event.taskId.trim() || !event.sessionId.trim()) throw new Error("Execution event identity is required")
  if (!/^session\.(execution\.(started|succeeded|failed|interrupted)|idle|step\.(started|first-token|ended|failed)|tool\.(input\.started|success|failed)|retry\.scheduled)$/.test(event.type)) {
    throw new Error("Unsupported execution event type")
  }
  if (!Number.isSafeInteger(event.occurredAt) || event.occurredAt < 0) throw new Error("Execution event timestamp is invalid")
  return {
    id: event.id.slice(0, 100), taskId: event.taskId.slice(0, 100), sessionId: event.sessionId.slice(0, 200),
    ...(event.assistantMessageId ? { assistantMessageId: event.assistantMessageId.slice(0, 200) } : {}),
    ...(event.toolCallId ? { toolCallId: event.toolCallId.slice(0, 200) } : {}),
    type: event.type, ...(event.toolName ? { toolName: event.toolName.slice(0, 100) } : {}),
    ...(event.detail ? { detail: event.detail.replace(/(token|password|secret|authorization)\s*[:=]\s*\S+/gi, "$1=[redacted]").slice(0, 240) } : {}),
    ...(event.attempt === undefined ? {} : { attempt: Math.max(0, Math.floor(event.attempt)) }), occurredAt: event.occurredAt,
  }
}
