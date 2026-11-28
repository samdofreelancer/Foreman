import type { OpenCodeGateway } from "./ports/opencode-gateway"
import type { ConversationRepository, TaskRepository } from "./ports/repositories"

const MAX_PENDING_SESSIONS = 512
const DEBOUNCE_MS = 180
const MAX_RETRIES = 5

/** Coalesces high-frequency SSE updates into bounded, ordered transcript snapshots.
 * The caller publishes SSE to clients before scheduling this asynchronous work. */
export class ConversationPersistenceService {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly inFlight = new Map<string, Promise<void>>()
  private readonly attempts = new Map<string, number>()
  private readonly dirty = new Set<string>()
  private readonly degradedSessions = new Set<string>()
  private closed = false

  constructor(private readonly tasks: TaskRepository, private readonly conversations: ConversationRepository,
    private readonly gateway: () => OpenCodeGateway | undefined) {}

  schedule(sessionId: string): void {
    if (this.closed) return
    const task = this.tasks.list().find((item) => item.sessionID === sessionId)
    if (!task) return
    const previous = this.timers.get(sessionId)
    if (previous) clearTimeout(previous)
    if (!previous && this.timers.size + this.inFlight.size >= MAX_PENDING_SESSIONS) {
      this.degradedSessions.add(sessionId)
      try { this.conversations.markDegraded(task.id, sessionId, Date.now()) } catch { /* SQLite is unavailable; keep degraded state in memory. */ }
      return
    }
    this.dirty.add(sessionId)
    this.timers.set(sessionId, setTimeout(() => {
      this.timers.delete(sessionId)
      void this.persist(sessionId, task.id)
    }, DEBOUNCE_MS))
  }

  async reconcileAll(): Promise<void> {
    for (const task of this.tasks.list()) if (task.sessionID) { this.dirty.add(task.sessionID); await this.persist(task.sessionID, task.id) }
  }

  async flush(): Promise<void> {
    for (const [sessionId, timer] of this.timers) {
      clearTimeout(timer)
      this.timers.delete(sessionId)
      this.dirty.add(sessionId)
      const task = this.tasks.list().find((item) => item.sessionID === sessionId)
      if (task) await this.persist(sessionId, task.id)
    }
    await Promise.allSettled(this.inFlight.values())
  }

  async close(): Promise<void> {
    this.closed = true
    await this.flush()
  }

  isDegraded(taskId: string): boolean {
    const task = this.tasks.getById(taskId)
    return !!task?.sessionID && this.degradedSessions.has(task.sessionID)
  }

  private async persist(sessionId: string, taskId: string): Promise<void> {
    const current = this.inFlight.get(sessionId)
    if (current) { await current; if (this.dirty.has(sessionId)) return this.persist(sessionId, taskId); return }
    this.dirty.delete(sessionId)
    const operation = (async () => {
      try {
        const gateway = this.gateway()
        if (!gateway?.readSessionMessages) throw new Error("OpenCode transcript API is unavailable")
        const messages = await gateway.readSessionMessages(sessionId)
        this.conversations.saveSnapshot(taskId, sessionId, messages, Date.now())
        this.attempts.delete(sessionId)
        this.degradedSessions.delete(sessionId)
      } catch {
        const attempt = (this.attempts.get(sessionId) ?? 0) + 1
        this.attempts.set(sessionId, attempt)
        this.degradedSessions.add(sessionId)
        try { this.conversations.markDegraded(taskId, sessionId, Date.now()) } catch { /* Keep live status when SQLite itself is unavailable. */ }
        if (!this.closed && attempt <= MAX_RETRIES) {
          const delay = Math.min(10_000, 250 * 2 ** (attempt - 1))
          const timer = setTimeout(() => {
            this.timers.delete(sessionId)
            void this.persist(sessionId, taskId)
          }, delay)
          this.timers.set(sessionId, timer)
        }
      }
    })()
    this.inFlight.set(sessionId, operation)
    try { await operation } finally { this.inFlight.delete(sessionId) }
  }
}
