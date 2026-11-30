import { OpenCode } from "@opencode/client"
import type { OpenCodeClient } from "@opencode/client"
import type {
  OpenCodeGateway, RuntimeCapabilities, RuntimeEvent, RuntimeMessage, RuntimeMessagePart, RuntimePermission, RuntimeProject, RuntimeQuestion, RuntimeSession,
} from "../../application/ports/opencode-gateway"

export type OpenCodeCredentials = { username?: string; password?: string }

export function validateOpenCodeEndpoint(value: string): string {
  const url = new URL(value)
  if (!(["http:", "https:"].includes(url.protocol))) throw new Error("OpenCode endpoint must use HTTP or HTTPS")
  if (url.username || url.password) throw new Error("Credentials must not be embedded in the OpenCode endpoint URL")
  if (url.search || url.hash) throw new Error("OpenCode endpoint must not contain a query string or fragment")
  return url.toString().replace(/\/$/, "")
}

export function createOpenCodeClient(endpoint: string, credentials?: OpenCodeCredentials, authorizationHeader?: string): OpenCodeClient {
  const baseUrl = validateOpenCodeEndpoint(endpoint)
  const parsed = new URL(baseUrl)
  const loopback = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]"
  if (credentials?.password && parsed.protocol !== "https:" && !loopback) {
    throw new Error("OpenCode credentials require HTTPS for non-loopback endpoints")
  }
  const headers = authorizationHeader
    ? { Authorization: authorizationHeader }
    : credentials?.password
      ? { Authorization: `Basic ${Buffer.from(`${credentials.username ?? "opencode"}:${credentials.password}`).toString("base64")}` }
      : undefined
  return OpenCode.make({ baseUrl, headers })
}

export class OpenCodeGatewayAdapter implements OpenCodeGateway {
  constructor(private readonly client: OpenCodeClient) {}

  async health(): Promise<{ connected: boolean; version?: string; reason?: string; capabilities?: RuntimeCapabilities }> {
    try {
      const info = await this.client.server.info()
      if (!/^2\.4\./.test(info.version)) return { connected: false, version: info.version, reason: `OpenCode ${info.version} is not supported; Foreman requires 2.4.x` }
      const capabilities: RuntimeCapabilities = { sessions: true, projects: true, events: true, permissions: true, forms: true, persistentPty: info.capabilities?.persistentPty }
      return {
        connected: true,
        version: info.version,
        capabilities,
      }
    } catch (error) {
      return { connected: false, reason: safeError(error) }
    }
  }

  async listProjects(): Promise<RuntimeProject[]> {
    return (await this.client.project.list()).map((project) => ({ directory: project.canonical, name: project.name ?? undefined }))
  }

  async listModels() {
    const [providers, models] = await Promise.all([this.client.provider.list(), this.client.model.list({ types: ["chat"] })])
    const providerNames = new Map(providers.data.map((provider) => [provider.id, provider.name]))
    return models.data.map((model) => ({
      providerID: model.providerID,
      providerName: providerNames.get(model.providerID) ?? model.providerID,
      id: model.id,
      name: model.name,
    })).sort((a, b) => a.providerName.localeCompare(b.providerName) || a.name.localeCompare(b.name))
  }

  async defaultModel() {
    const result = await this.client.model.default()
    return result.data ? { providerID: result.data.providerID, id: result.data.id } : undefined
  }

  async createSession(input: { directory: string; title: string; agent?: string; model?: { providerID: string; id: string } }): Promise<RuntimeSession> {
    const session = await this.client.session.create({ title: input.title, agent: input.agent, model: input.model, location: { directory: input.directory } })
    return mapSession(session)
  }

  async sendPrompt(input: { sessionId: string; text: string }) {
    await this.client.session.prompt({ sessionID: input.sessionId, text: input.text })
  }

  async sendFollowUp(input: { sessionId: string; text: string; model?: { providerID: string; id: string } }) {
    if (input.model) await this.client.session.switchModel({ sessionID: input.sessionId, model: input.model })
    await this.client.session.prompt({ sessionID: input.sessionId, text: input.text, delivery: "queue" })
  }

  async interrupt(sessionId: string) {
    await this.client.session.interrupt({ sessionID: sessionId })
  }

  async readSession(sessionId: string): Promise<RuntimeSession | undefined> {
    try { return mapSession(await this.client.session.get({ sessionID: sessionId })) }
    catch (error) {
      if (statusCode(error) === 404) return undefined
      throw error
    }
  }

  async readSessionMessages(sessionId: string): Promise<RuntimeMessage[]> {
    // Use OpenCode's session context endpoint: it returns the canonical ordered
    // conversation (including tool parts) in one response and is also what the
    // existing runtime path used before the richer message projection.
    const messages = await this.client.session.context({ sessionID: sessionId })
    return messages.flatMap((message): RuntimeMessage[] => {
      if (message.type === "user") return [{ id: message.id, role: "user", text: message.text, createdAt: message.time.created }]
      if (message.type !== "assistant") return []
      // Reasoning parts are intentionally excluded. Execution parts are operational
      // telemetry (tool input/result/status), not model chain-of-thought.
      const parts: RuntimeMessagePart[] = message.content.flatMap((part): RuntimeMessagePart[] => {
        if (part.type === "text") return [{ type: "text" as const, text: part.text.slice(0, 40_000) }]
        if (part.type !== "tool") return []
        const state = part.state
        const input = state.status === "streaming"
          ? parseToolInput(state.input)
          : sanitizeRecord(state.input)
        const content = "content" in state ? state.content : undefined
        const output = content?.map((item) => item.type === "text" ? safeText(item.text, 8_000) : `[File: ${item.name ?? item.uri} · ${item.mime}]`).join("\n").slice(0, 40_000)
        const error = "error" in state ? safeText(state.error.message, 4_000) : undefined
        const metadata = "metadata" in state ? sanitizeRecord(state.metadata) : undefined
        return [{
          type: "tool" as const, id: part.id, name: part.name, status: state.status,
          input, ...(output ? { output } : {}), ...(error ? { error } : {}), ...(metadata && Object.keys(metadata).length ? { metadata } : {}),
          startedAt: part.time.ran ?? part.time.created, ...(part.time.completed ? { finishedAt: part.time.completed } : {}),
        }]
      })
      const text = parts.filter((part) => part.type === "text").map((part) => part.text).join("\n").trim()
      return [{
        id: message.id, role: "assistant", text, parts, createdAt: message.time.created, ...(message.finish ? { finish: message.finish } : {}),
        model: { providerID: message.model.providerID, id: message.model.id },
      }]
    })
  }

  async listPendingPermissions(sessionId?: string): Promise<RuntimePermission[]> {
    if (!sessionId) return []
    // Use the same global pending-request endpoint used by replyPermission.
    // The session-scoped permission endpoint can return session permission state
    // without exposing every outstanding tool approval on newer OpenCode builds.
    const pending = await this.client.permission.request.list()
    return pending.data.filter((item) => item.sessionID === sessionId).map((item) => ({
      id: item.id, sessionId: item.sessionID, title: item.action,
      metadata: { resources: item.resources, message: item.message },
    }))
  }

  async replyPermission(input: { permissionId: string; response: "once" | "always" | "reject" }) {
    const pending = await this.client.permission.request.list()
    const match = pending.data.find((item) => item.id === input.permissionId)
    if (!match) throw new Error("Permission request is no longer pending")
    await this.client.permission.reply({ sessionID: match.sessionID, requestID: input.permissionId, decision: input.response })
  }

  async listPendingQuestions(sessionId?: string): Promise<RuntimeQuestion[]> {
    if (!sessionId) return []
    const forms = await this.client.session.form.list({ sessionID: sessionId })
    return forms.map((form) => ({
      id: form.id, sessionId: form.sessionID,
      questions: form.fields.map((field) => ({ key: field.key, question: field.title ?? field.key, options: "options" in field ? field.options?.map((option) => option.label) : undefined })),
    }))
  }

  async replyQuestion(input: { requestId: string; answers: string[][] }) {
    const pending = await this.client.form.list()
    const match = pending.data.find((item) => item.id === input.requestId)
    if (!match) throw new Error("Form request is no longer pending")
    const detail = await this.client.session.form.get({ sessionID: match.sessionID, formID: input.requestId })
    const answer = Object.fromEntries(input.answers.map((value, index) => [detail.fields[index]?.key ?? String(index), value]))
    await this.client.session.form.reply({ sessionID: match.sessionID, formID: input.requestId, answer })
  }

  subscribeEvents(signal?: AbortSignal): AsyncIterable<RuntimeEvent> {
    const source = this.client.event.subscribe({ signal })
    return {
      async *[Symbol.asyncIterator]() {
        for await (const event of source) {
          if (!safeEventTypes.has(event.type)) continue
          const payload = "data" in event ? event.data : undefined
          yield { type: event.type, properties: sanitizeEventPayload(payload, event.type) }
        }
      },
    }
  }
}

function mapSession(session: Awaited<ReturnType<OpenCodeClient["session"]["get"]>>): RuntimeSession {
  return { id: session.id, title: session.title, directory: session.location?.directory, status: session.outcome ?? (session.time?.busy ? "busy" : session.time?.idle ? "idle" : undefined) }
}

function statusCode(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined
  const candidate = error as { status?: number; statusCode?: number; _tag?: string }
  if (candidate._tag === "SessionNotFoundError") return 404
  return candidate.status ?? candidate.statusCode
}

function safeError(error: unknown): string {
  return error instanceof Error ? error.message.replace(/(authorization|password|token)\s*[:=]\s*\S+/gi, "$1=[redacted]").slice(0, 240) : "OpenCode connection failed"
}

const sensitiveKey = /(authorization|password|passwd|secret|token|api[_-]?key|cookie|private[_-]?key|credential|env)/i
function safeText(value: string, limit = 8_000): string {
  return value.replace(/(bearer\s+)[a-z0-9._~+/-]+=*/gi, "$1[redacted]")
    .replace(/((?:password|passwd|secret|token|api[_-]?key|authorization)\s*[:=]\s*)[^\s,;]+/gi, "$1[redacted]")
    .slice(0, limit)
}
function sanitizeRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const result: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value as Record<string, unknown>).slice(0, 80)) {
    if (sensitiveKey.test(key)) { result[key] = "[redacted]"; continue }
    if (typeof item === "string") result[key] = safeText(item)
    else if (typeof item === "number" || typeof item === "boolean" || item === null) result[key] = item
    else if (Array.isArray(item)) result[key] = item.slice(0, 50).map((entry) => typeof entry === "string" ? safeText(entry, 2_000) : entry && typeof entry === "object" ? sanitizeRecord(entry) ?? "[omitted]" : entry)
    else if (typeof item === "object") result[key] = sanitizeRecord(item) ?? "[omitted]"
  }
  return result
}
function parseToolInput(value: string): Record<string, unknown> | undefined {
  try { return sanitizeRecord(JSON.parse(value)) } catch { return { raw: safeText(value) } }
}

const safeEventTypes = new Set([
  "server.connected", "project.updated", "session.created", "session.deleted", "session.renamed",
  "session.metadata.updated", "session.execution.started", "session.execution.succeeded",
  "session.execution.failed", "session.execution.interrupted", "session.idle", "session.status",
  "session.step.started", "session.step.first-token", "session.step.ended", "session.step.failed",
  "session.text.delta", "session.tool.input.started", "session.tool.success", "session.tool.failed",
  "session.tool.progress", "session.message.content.updated",
  "session.retry.scheduled",
  "permission.asked", "permission.replied", "form.created", "form.replied", "form.cancelled",
])
const forbiddenEventKeys = /^(text|content|transcript|prompt|token|password|authorization|secret|body|delta|message)$/i
function sanitizeEventPayload(value: unknown, type: string): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const data = value as Record<string, unknown>
  const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined
  const assistantMessageID = typeof data.assistantMessageID === "string" ? data.assistantMessageID : undefined
  if (type === "session.text.delta") {
    return sessionID && assistantMessageID && typeof data.delta === "string"
      ? { sessionID, assistantMessageID, ordinal: data.ordinal, delta: data.delta.slice(0, 8_000) }
      : undefined
  }
  if (type === "session.tool.input.started") {
    const part = data.part && typeof data.part === "object" ? data.part as Record<string, unknown> : undefined
    const state = part?.state && typeof part.state === "object" ? part.state as Record<string, unknown> : undefined
    const input = data.input ?? state?.input
    const id = typeof data.id === "string" ? data.id : typeof part?.id === "string" ? part.id : undefined
    const name = typeof data.name === "string" ? data.name : typeof data.tool === "string" ? data.tool : typeof part?.tool === "string" ? part.tool : undefined
    const detail = safeToolInputSummary(input)
    return sessionID && id && name
      ? { sessionID, assistantMessageID, id, name: name.slice(0, 100), ...(detail ? { detail } : {}) }
      : undefined
  }
  if (["session.tool.success", "session.tool.failed"].includes(type)) {
    const part = data.part && typeof data.part === "object" ? data.part as Record<string, unknown> : undefined
    const id = typeof data.id === "string" ? data.id : typeof part?.id === "string" ? part.id : undefined
    return sessionID && id ? { sessionID, assistantMessageID, id } : undefined
  }
  if (type.startsWith("session.step.")) {
    return sessionID && assistantMessageID
      ? { sessionID, assistantMessageID, ...(typeof data.finish === "string" ? { finish: data.finish } : {}) }
      : undefined
  }
  if (type === "session.retry.scheduled") {
    return sessionID && assistantMessageID && typeof data.at === "number"
      ? { sessionID, assistantMessageID, attempt: data.attempt, at: data.at }
      : undefined
  }
  return sanitizeObject(value, 0) as Record<string, unknown>
}

function safeToolInputSummary(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const input = value as Record<string, unknown>
  const fields = ["filePath", "path", "pattern", "glob", "include"]
  for (const key of fields) {
    const candidate = input[key]
    if (typeof candidate !== "string" || !candidate.trim()) continue
    const safe = candidate.replace(/(token|password|secret|authorization)\s*[:=]\s*\S+/gi, "$1=[redacted]").slice(0, 240)
    return `${key}: ${safe}`
  }
  return undefined
}

function sanitizeObject(value: unknown, depth: number): unknown {
  if (depth > 4) return undefined
  if (Array.isArray(value)) return value.slice(0, 100).map((item) => sanitizeObject(item, depth + 1))
  if (typeof value === "string") return value.slice(0, 2_000)
  if (typeof value !== "object" || value === null) return value
  return Object.fromEntries(Object.entries(value).filter(([key]) => !forbiddenEventKeys.test(key))
    .map(([key, item]) => [key, sanitizeObject(item, depth + 1)]))
}
