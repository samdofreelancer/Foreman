import type { ActivityEvent } from "../../domain/activity"
import type { Project } from "../../domain/project"
import type { Task } from "../../domain/task"
import type { ConversationMessage } from "../../domain/conversation"

export interface TaskRepository {
  create(task: Task): void
  getById(id: string): Task | undefined
  list(): Task[]
  update(task: Task): void
  delete(id: string): boolean
  /** Atomically links a previously unlinked task to one session. */
  claimStart(taskId: string, claimToken: string, now: number): boolean
  releaseStart(taskId: string, claimToken: string, error: string, now: number): boolean
  clearStartClaim(taskId: string): boolean
  claimSession(taskId: string, sessionId: string, now: number, claimToken: string): boolean
  setInitialPromptState(taskId: string, state: "pending" | "sent" | "failed", error: string | undefined, now: number, clearError?: boolean): void
}

export interface ProjectRepository {
  create(project: Project): void
  getById(id: string): Project | undefined
  getByDirectory(directory: string): Project | undefined
  list(): Project[]
  update(project: Project): void
  delete(id: string): boolean
}

export interface ActivityRepository {
  append(event: ActivityEvent): void
  listForTask(taskId: string): ActivityEvent[]
  listRecent(limit: number): ActivityEvent[]
}

export type ExecutionEvent = {
  id: string
  taskId: string
  sessionId: string
  assistantMessageId?: string
  toolCallId?: string
  type: string
  toolName?: string
  detail?: string
  attempt?: number
  occurredAt: number
}

export interface ExecutionEventRepository {
  append(event: ExecutionEvent): void
  listForTask(taskId: string): ExecutionEvent[]
}

export type ConversationPersistenceState = { status: "persisted" | "degraded"; lastCommittedSequence: number; updatedAt: number }
export interface ConversationRepository {
  saveSnapshot(taskId: string, sessionId: string, messages: ConversationMessage[], now: number): ConversationPersistenceState
  markDegraded(taskId: string, sessionId: string, now: number): void
  markAllDegraded(now: number): void
  listForTask(taskId: string): ConversationMessage[]
  stateForTask(taskId: string): ConversationPersistenceState | undefined
}

export interface TransactionRunner {
  transaction<T>(operation: () => T): T
}

export type RuntimeConnectionSettings = {
  mode: "managed" | "external"
  endpoint?: string
  executable?: string
  username?: string
  secretRef?: string
  credentialRequired: boolean
  autoConnect: boolean
  updatedAt: number
}

export type ModelReference = { providerID: string; id: string }
export interface ModelSettingsRepository {
  getDefaultModel(): ModelReference | undefined
  saveDefaultModel(model: ModelReference | undefined): void
}

export interface RuntimeSettingsRepository {
  get(): RuntimeConnectionSettings | undefined
  save(settings: RuntimeConnectionSettings): void
}
