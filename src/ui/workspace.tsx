import { createEffect, createMemo, createSignal, For, Index, on, onCleanup, Show } from "solid-js"
import { applyTaskFilters, normalizeProjectDirectory } from "../domain/filters"
import { groupTasks } from "../domain/columns"
import type { Task, TaskColumn } from "../domain/task"
import type { Project } from "../domain/project"
import type { ActivityEvent } from "../domain/activity"
import type { AttentionItem } from "../application/inbox"
import { toolActivityLabel } from "../domain/execution-timeline"
import { groupAssistantTurns, isLiveAssistantMessagePersisted, mergeLiveAssistantMessage } from "../domain/conversation"
import type { AppRoute } from "./routes"

type RuntimeView = { status: "connected" | "stale" | "connecting" | "disconnected"; mode?: "managed" | "external"; version?: string; reason?: string; sessionBaseUrl?: string }
type SavedRuntimeSettings = { mode: "managed" | "external"; endpoint?: string; executable?: string; username?: string; credentialRequired: boolean; autoConnect: boolean; updatedAt: number }
type ModelOption = { providerID: string; providerName: string; id: string; name: string }
type ModelReference = { providerID: string; id: string }
type HealthView = { status: "ok" | "degraded"; server?: { status: string; uptimeSeconds: number; nodeVersion: string }; database?: { status: string; schemaVersion: number; message?: string }; runtime?: RuntimeView }
type BackupPreview = { token: string; manifest: { createdAt: string; schemaVersion: number; databaseBytes: number }; counts: { tasks: number; projects: number; activities: number; executionEvents?: number; conversationMessages?: number } }
type TaskMessagePart = { type: "text"; text: string } | { type: "tool"; id: string; name: string; status: "running" | "completed" | "error" | "streaming"; input?: Record<string, unknown>; output?: string; error?: string; metadata?: Record<string, unknown>; truncated?: boolean; startedAt: number; finishedAt?: number }
type TaskMessage = { id: string; role: "user" | "assistant"; text: string; createdAt: number; finish?: "stop" | "length" | "tool-calls" | "content-filter" | "error" | "unknown"; model?: { providerID: string; id: string }; parts?: TaskMessagePart[]; truncated?: boolean }
type ConversationPersistenceView = { status: "persisted" | "degraded"; lastCommittedSequence: number; updatedAt: number }
type InboxItemView = AttentionItem & { readAt?: number }
type Props = { route: AppRoute; csrfToken: string; onNavigate(path: AppRoute): void; onRuntimeChange(status: RuntimeView): void; onInboxCountChange(count: number): void }
const columns: Array<{ id: TaskColumn; label: string; hint: string }> = [
  { id: "todo", label: "Todo", hint: "Ideas and upcoming work" },
  { id: "ready", label: "Ready", hint: "Prepared to execute" },
  { id: "doing", label: "Doing", hint: "Controlled by OpenCode" },
  { id: "done", label: "Done", hint: "Completed work" },
]
const expandedExecutionDetails = new Set<string>()

async function request<T>(path: string, csrf: string, method = "GET", body?: unknown): Promise<T> {
  const response = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: {
      accept: "application/json",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(method === "GET" ? {} : { "x-csrf-token": csrf }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  if (!response.ok) {
    const payload: unknown = await response.json().catch(() => undefined)
    const message = payload && typeof payload === "object" && "error" in payload
      && payload.error && typeof payload.error === "object" && "message" in payload.error
      && typeof payload.error.message === "string" ? payload.error.message : `Request failed (${response.status})`
    throw new Error(message)
  }
  if (response.status === 204) return undefined as T
  return response.json() as Promise<T>
}

function projectLabel(task: Task) {
  return task.projectName || task.projectDirectory.split(/[\\/]/).filter(Boolean).at(-1) || task.projectDirectory
}

function formatDate(value: number) {
  return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }).format(value)
}

type InlinePart = { type: "text" | "strong" | "emphasis" | "strike" | "code" | "link"; value: string; href?: string }
type MarkdownBlock = { type: "paragraph" | "heading" | "quote" | "code" | "unordered-list" | "ordered-list" | "rule"; text?: string; level?: number; language?: string; items?: string[] }

function parseInlineMarkdown(source: string): InlinePart[] {
  const parts: InlinePart[] = []
  const pattern = /(\*\*[^*]+\*\*|__[^_]+__|~~[^~]+~~|`[^`]+`|\*[^*\n]+\*|_[^_\n]+_|\[[^\]]+\]\([^)]+\))/g
  let offset = 0
  for (const match of source.matchAll(pattern)) {
    const index = match.index ?? 0
    if (index > offset) parts.push({ type: "text", value: source.slice(offset, index) })
    const token = match[0]
    if (token.startsWith("**") || token.startsWith("__")) parts.push({ type: "strong", value: token.slice(2, -2) })
    else if (token.startsWith("~~")) parts.push({ type: "strike", value: token.slice(2, -2) })
    else if (token.startsWith("`")) parts.push({ type: "code", value: token.slice(1, -1) })
    else if (token.startsWith("*") || token.startsWith("_")) parts.push({ type: "emphasis", value: token.slice(1, -1) })
    else {
      const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token)
      if (link) parts.push({ type: "link", value: link[1], href: link[2] })
      else parts.push({ type: "text", value: token })
    }
    offset = index + token.length
  }
  if (offset < source.length) parts.push({ type: "text", value: source.slice(offset) })
  return parts
}

function parseMessageMarkdown(source: string): MarkdownBlock[] {
  const lines = source.replaceAll("\r\n", "\n").replaceAll("\r", "\n").split("\n")
  const blocks: MarkdownBlock[] = []
  let index = 0
  while (index < lines.length) {
    const line = lines[index]
    if (!line.trim()) { index++; continue }
    if (line.startsWith("```")) {
      const language = line.slice(3).trim()
      const code: string[] = []
      index++
      while (index < lines.length && !lines[index].startsWith("```")) code.push(lines[index++])
      if (index < lines.length) index++
      blocks.push({ type: "code", text: code.join("\n"), language })
      continue
    }
    const heading = /^(#{1,6})\s+(.+)$/.exec(line)
    if (heading) { blocks.push({ type: "heading", level: heading[1].length, text: heading[2] }); index++; continue }
    if (/^\s*(---+|___+|\*\*\*+)\s*$/.test(line)) { blocks.push({ type: "rule" }); index++; continue }
    if (/^>\s?/.test(line)) {
      const quote: string[] = []
      while (index < lines.length && /^>\s?/.test(lines[index])) quote.push(lines[index++].replace(/^>\s?/, ""))
      blocks.push({ type: "quote", text: quote.join("\n") }); continue
    }
    const unordered = /^\s*[-*+]\s+(.+)$/.exec(line)
    const ordered = /^\s*\d+[.)]\s+(.+)$/.exec(line)
    if (unordered || ordered) {
      const type = unordered ? "unordered-list" : "ordered-list"
      const items: string[] = []
      while (index < lines.length) {
        const item = type === "unordered-list" ? /^\s*[-*+]\s+(.+)$/.exec(lines[index]) : /^\s*\d+[.)]\s+(.+)$/.exec(lines[index])
        if (!item) break
        items.push(item[1]); index++
      }
      blocks.push({ type, items }); continue
    }
    const paragraph: string[] = []
    while (index < lines.length && lines[index].trim() && !/^(#{1,6}\s|```|>\s?|\s*[-*+]\s+|\s*\d+[.)]\s+|\s*(---+|___+|\*\*\*+)\s*$)/.test(lines[index])) paragraph.push(lines[index++])
    if (paragraph.length) blocks.push({ type: "paragraph", text: paragraph.join("\n") })
    else { blocks.push({ type: "paragraph", text: lines[index] }); index++ }
  }
  return blocks
}

function safeMarkdownHref(href: string): string | undefined {
  try {
    const url = new URL(href)
    return ["https:", "http:", "mailto:"].includes(url.protocol) ? url.href : undefined
  } catch { return undefined }
}

function renderInlineMarkdown(source: string) {
  return parseInlineMarkdown(source).map((part) => {
    if (part.type === "strong") return <strong>{part.value}</strong>
    if (part.type === "emphasis") return <em>{part.value}</em>
    if (part.type === "strike") return <del>{part.value}</del>
    if (part.type === "code") return <code class="message-inline-code">{part.value}</code>
    if (part.type === "link") {
      const href = safeMarkdownHref(part.href ?? "")
      return href ? <a href={href} target="_blank" rel="noreferrer">{part.value}</a> : <span>{part.value}</span>
    }
    return <span>{part.value}</span>
  })
}

function MessageMarkdown(props: { source: string }) {
  return <div class="message-markdown"><For each={parseMessageMarkdown(props.source)}>{(block) => {
    if (block.type === "heading") return <h4 class={`message-heading message-heading-${block.level}`}>{renderInlineMarkdown(block.text ?? "")}</h4>
    if (block.type === "quote") return <blockquote>{renderInlineMarkdown(block.text ?? "")}</blockquote>
    if (block.type === "code") return <div class="message-code"><Show when={block.language}><span class="message-code-language">{block.language}</span></Show><pre><code>{block.text}</code></pre></div>
    if (block.type === "unordered-list") return <ul><For each={block.items}>{(item) => <li>{renderInlineMarkdown(item)}</li>}</For></ul>
    if (block.type === "ordered-list") return <ol><For each={block.items}>{(item) => <li>{renderInlineMarkdown(item)}</li>}</For></ol>
    if (block.type === "rule") return <hr />
    return <p>{renderInlineMarkdown(block.text ?? "")}</p>
  }}</For></div>
}

function ToolExecutionPart(props: { part: Extract<TaskMessagePart, { type: "tool" }>; keepOpen?: boolean }) {
  const part = () => props.part
  const disclosureKey = `tool:${part().id}`
  const [expanded, setExpanded] = createSignal(expandedExecutionDetails.has(disclosureKey))
  const active = () => part().status === "running" || part().status === "streaming"
  const statusLabel = () => part().status === "completed" ? "Completed" : part().status === "error" ? "Failed" : part().status === "streaming" ? "Preparing" : "Running"
  const duration = () => { const end = part().finishedAt; return end !== undefined && end >= part().startedAt ? `${((end - part().startedAt) / 1000).toFixed(1)}s` : undefined }
  const input = () => part().input ? JSON.stringify(part().input, null, 2) : "No input details reported"
  const inputPreview = () => {
    const fields = part().input ?? {}
    const preferred = ["command", "filePath", "path", "pattern", "query", "url", "description"]
    const entry = preferred.map((key) => [key, fields[key]] as const).find(([, value]) => typeof value === "string" && value.trim())
      ?? Object.entries(fields).find(([, value]) => typeof value === "string" && value.trim())
    return entry ? String(entry[1]).replace(/\s+/g, " ").slice(0, 140) : ""
  }
  const metadata = () => part().metadata ? JSON.stringify(part().metadata, null, 2) : ""
  return <details class={`tool-execution tool-execution-${part().status}`} open={active() || props.keepOpen || expanded()}>
    <summary onClick={(event) => { event.preventDefault(); const next = !expanded(); if (next) expandedExecutionDetails.add(disclosureKey); else expandedExecutionDetails.delete(disclosureKey); setExpanded(next) }}><span class="tool-execution-icon">{part().name === "bash" ? "⌘" : part().name === "edit" || part().name === "write" ? "✎" : "⚙"}</span><strong>{toolActivityLabel(part().name)}</strong><code>{part().name}</code><small class="tool-execution-preview">{inputPreview()}</small><span class={`tool-execution-status tool-status-${part().status}`}>{statusLabel()}</span><Show when={duration()}><time>{duration()}</time></Show></summary>
    <div class="tool-execution-body">
      <section><h5>Input</h5><pre>{input()}</pre></section>
      <Show when={part().truncated}><p class="form-note">This tool payload was truncated to protect storage limits. The displayed content is not complete.</p></Show>
      <Show when={part().output}><section><h5>Output</h5><pre>{part().output}</pre></section></Show>
      <Show when={part().error}><section class="tool-execution-error"><h5>Error</h5><pre>{part().error}</pre></section></Show>
      <Show when={metadata()}><details class="tool-execution-metadata"><summary>Additional metadata / file diff</summary><pre>{metadata()}</pre></details></Show>
    </div>
  </details>
}

function MessageParts(props: { message: TaskMessage }) {
  const tools = () => props.message.parts?.filter((part): part is Extract<TaskMessagePart, { type: "tool" }> => part.type === "tool") ?? []
  const active = () => tools().some((part) => part.status === "running" || part.status === "streaming")
  // Keep the whole tool group open between individual calls. OpenCode can
  // finish one assistant tool message and only emit the next one moments later;
  // `finish: tool-calls` means the assistant turn is not complete yet.
  const awaitingAssistantResponse = () => props.message.finish === "tool-calls"
  const disclosureKey = `group:${props.message.id}`
  const [expanded, setExpanded] = createSignal(expandedExecutionDetails.has(disclosureKey))
  const failed = () => tools().some((part) => part.status === "error")
  const summary = () => active() || awaitingAssistantResponse() ? "Working" : failed() ? "Completed with errors" : "Worked"
  return <div class="message-parts">
    <Show when={props.message.truncated}><p class="form-note">This message was truncated to stay within Foreman storage limits.</p></Show>
    <Show when={tools().length > 0}>
      <details class={`execution-group ${active() || awaitingAssistantResponse() ? "execution-group-active" : ""} ${failed() ? "execution-group-failed" : ""}`} open={active() || awaitingAssistantResponse() || expanded()}>
        <summary onClick={(event) => { event.preventDefault(); const next = !expanded(); if (next) expandedExecutionDetails.add(disclosureKey); else expandedExecutionDetails.delete(disclosureKey); setExpanded(next) }}><span class="execution-group-indicator">{active() || awaitingAssistantResponse() ? "◌" : failed() ? "!" : "✓"}</span><strong>{summary()}</strong><span>{tools().length} {tools().length === 1 ? "operation" : "operations"}</span><span class="execution-group-status">{active() || awaitingAssistantResponse() ? "In progress" : failed() ? "Needs attention" : "Finished"}</span><span class="execution-group-chevron">⌄</span></summary>
      <div class="execution-group-list"><Index each={tools()}>{(part) => <ToolExecutionPart part={part()} keepOpen={awaitingAssistantResponse()}/>}</Index></div>
      </details>
    </Show>
    <Show when={props.message.text.trim()}><MessageMarkdown source={props.message.text}/></Show>
  </div>
}

function executionLabel(task: Task, runtime: RuntimeView) {
  if (!task.sessionID) return task.startPending ? "Unknown · inspect OpenCode before retrying" : "Not started"
  if (task.initialPromptState === "pending") return "Unknown · initial prompt delivery was interrupted"
  if (task.initialPromptState === "failed") return "Failed · initial prompt needs resend"
  if (task.lastError) return "Failed / attention required"
  if (task.column === "done") return "Succeeded"
  if (runtime.status === "stale") return "Stale · reconnecting to OpenCode"
  if (runtime.status !== "connected") return "Disconnected · session link retained"
  return "Session linked · OpenCode connected"
}

export function Workspace(props: Props) {
  const [tasks, setTasks] = createSignal<Task[]>([])
  const [projects, setProjects] = createSignal<Project[]>([])
  const [activities, setActivities] = createSignal<ActivityEvent[]>([])
  const [inboxItems, setInboxItems] = createSignal<InboxItemView[]>([])
  const [inboxFilter, setInboxFilter] = createSignal<"all" | "unread" | "permission" | "question" | "issues">("all")
  const [inboxQuery, setInboxQuery] = createSignal("")
  const [loading, setLoading] = createSignal(true)
  const [error, setError] = createSignal("")
  const [taskActionError, setTaskActionError] = createSignal("")
  const [taskFormError, setTaskFormError] = createSignal("")
  const [conversationError, setConversationError] = createSignal("")
  const [query, setQuery] = createSignal("")
  const [projectFilter, setProjectFilter] = createSignal("")
  const [selected, setSelected] = createSignal<Task | undefined>()
  const [editing, setEditing] = createSignal(false)
  const [showCreate, setShowCreate] = createSignal(false)
  const [dragged, setDragged] = createSignal<string | undefined>()
  const [formTitle, setFormTitle] = createSignal("")
  const [formDescription, setFormDescription] = createSignal("")
  const [formProject, setFormProject] = createSignal("")
  const [formProjectName, setFormProjectName] = createSignal("")
  const [formAgent, setFormAgent] = createSignal("build")
  const [formProvider, setFormProvider] = createSignal("")
  const [formModel, setFormModel] = createSignal("")
  const [availableModels, setAvailableModels] = createSignal<ModelOption[]>([])
  const [defaultModel, setDefaultModel] = createSignal<ModelReference | undefined>()
  const [openCodeDefaultModel, setOpenCodeDefaultModel] = createSignal<ModelReference | undefined>()
  const [modelSelection, setModelSelection] = createSignal("")
  const [modelBusy, setModelBusy] = createSignal(false)
  const [modelError, setModelError] = createSignal("")
  const [projectName, setProjectName] = createSignal("")
  const [projectDirectory, setProjectDirectory] = createSignal("")
  const [folderPickerBusy, setFolderPickerBusy] = createSignal(false)
  const [projectQuery, setProjectQuery] = createSignal("")
  const [saving, setSaving] = createSignal(false)
  const [runtimeBusy, setRuntimeBusy] = createSignal(false)
  const [runtimeActionError, setRuntimeActionError] = createSignal("")
  const [runtimeStatus, setRuntimeStatus] = createSignal<RuntimeView>({ status: "disconnected" })
  let previousRoute = props.route
  createEffect(() => {
    if (previousRoute === props.route) return
    previousRoute = props.route
    setError("")
    setTaskActionError("")
    if (props.route !== "/board") setConversationError("")
  })
  let previousSelectedTaskId = selected()?.id
  createEffect(() => {
    const selectedTaskId = selected()?.id
    if (selectedTaskId === previousSelectedTaskId) return
    previousSelectedTaskId = selectedTaskId
    setTaskActionError("")
    setConversationError("")
  })
  const [runtimeMode, setRuntimeMode] = createSignal<"managed" | "external">("managed")
  const [runtimeExecutable, setRuntimeExecutable] = createSignal("")
  const [runtimeEndpoint, setRuntimeEndpoint] = createSignal("http://127.0.0.1:4096")
  const [runtimeUsername, setRuntimeUsername] = createSignal("opencode")
  const [runtimePassword, setRuntimePassword] = createSignal("")
  const [savedRuntimeSettings, setSavedRuntimeSettings] = createSignal<SavedRuntimeSettings | undefined>()
  const [healthInfo, setHealthInfo] = createSignal<HealthView>()
  const [discoveredProjects, setDiscoveredProjects] = createSignal<Array<{ directory: string; name?: string }>>([])
  const [discoveryBusy, setDiscoveryBusy] = createSignal(false)
  const [discoveredQuery, setDiscoveredQuery] = createSignal("")
  const [discoveredFilter, setDiscoveredFilter] = createSignal<"all" | "available" | "added">("all")
  const [backupBusy, setBackupBusy] = createSignal(false)
  const [backupNotice, setBackupNotice] = createSignal("")
  const [restorePreview, setRestorePreview] = createSignal<BackupPreview>()
  const [followUpText, setFollowUpText] = createSignal("")
  const [followUpModel, setFollowUpModel] = createSignal("")
  createEffect(() => { selected()?.id; setFollowUpModel("") })
  const [taskMessages, setTaskMessages] = createSignal<TaskMessage[]>([])
  const [conversationPersistence, setConversationPersistence] = createSignal<ConversationPersistenceView>()
  const [liveProgress, setLiveProgress] = createSignal("")
  const [liveProgressActive, setLiveProgressActive] = createSignal(false)
  const [liveExecutionStarted, setLiveExecutionStarted] = createSignal(false)
  const [liveMessage, setLiveMessage] = createSignal<{ id: string; text: string; createdAt: number }>()
  let conversationAutoFollow = true
  let conversationScrollElement: HTMLDivElement | undefined
  const conversationMessages = createMemo(() => {
    const grouped = groupAssistantTurns(taskMessages())
    return mergeLiveAssistantMessage(grouped, liveMessage())
  })
  const conversationPersistenceLabel = createMemo(() => {
    if (conversationPersistence()?.status === "degraded") return "Persistence needs recovery"
    const liveNotPersisted = !!liveMessage() && !isLiveAssistantMessagePersisted(groupAssistantTurns(taskMessages()), liveMessage())
    if (liveProgressActive() || liveNotPersisted) return "Pending save to Foreman"
    return conversationPersistence()?.lastCommittedSequence ? "Saved in Foreman" : "Syncing to Foreman"
  })
  let pullRefreshStartY: number | undefined

  const handleTaskViewTouchStart = (event: TouchEvent) => {
    if (!window.matchMedia("(max-width: 760px)").matches || event.touches.length !== 1) return
    const target = event.target
    if (target instanceof Element && target.closest("textarea, input, button, a, summary, select")) return
    const conversation = conversationScrollElement
    if (conversation && conversation.scrollTop > 0) return
    pullRefreshStartY = event.touches[0]?.clientY
  }

  const handleTaskViewTouchEnd = (event: TouchEvent) => {
    if (pullRefreshStartY === undefined) return
    const endY = event.changedTouches[0]?.clientY
    const pullDistance = endY === undefined ? 0 : endY - pullRefreshStartY
    pullRefreshStartY = undefined
    if (pullDistance >= 100) window.location.reload()
  }

  const jumpToLatestMessage = (behavior: ScrollBehavior = "smooth") => {
    conversationAutoFollow = true
    const conversation = document.querySelector<HTMLElement>(".conversation-scroll")
    if (conversation) conversation.scrollTo({ top: conversation.scrollHeight, behavior })
  }

  const scheduleLatestMessageScroll = () => {
    if (!conversationAutoFollow) return
    window.requestAnimationFrame(() => window.requestAnimationFrame(() => {
      if (!conversationAutoFollow) return
      const conversation = conversationScrollElement
      if (conversation) conversation.scrollTo({ top: conversation.scrollHeight, behavior: "instant" })
    }))
  }

  // Follow every transcript mutation, including tool-part updates and the
  // final persisted assistant message after live progress has stopped.
  createEffect(() => {
    const latest = conversationMessages().at(-1)
    if (!latest) return
    const fingerprint = `${latest.id}:${latest.text}:${latest.parts?.map((part) => part.type === "tool" ? `${part.id}:${part.status}:${part.output ?? ""}:${part.error ?? ""}` : part.text).join("|") ?? ""}`
    void fingerprint
    scheduleLatestMessageScroll()
  })

  const handleEscape = (event: KeyboardEvent) => {
    if (event.key !== "Escape") return
    setSelected(undefined)
    setEditing(false)
    setShowCreate(false)
  }
  window.addEventListener("keydown", handleEscape)
  onCleanup(() => window.removeEventListener("keydown", handleEscape))

  const handleOutsideTaskClick = (event: PointerEvent) => {
    if (!selected() || editing() || showCreate()) return
    const target = event.target
    if (target instanceof Element && !target.closest(".task-view")) setSelected(undefined)
  }
  document.addEventListener("pointerdown", handleOutsideTaskClick)
  onCleanup(() => document.removeEventListener("pointerdown", handleOutsideTaskClick))

  const closeTaskOptionsOnOutsideClick = (event: MouseEvent) => {
    const target = event.target
    if (!(target instanceof Element) || target.closest(".task-options")) return
    document.querySelectorAll<HTMLDetailsElement>(".task-options[open]").forEach((menu) => menu.removeAttribute("open"))
  }

  createEffect(() => {
    // Task Details is a full-screen workspace, not a modal. Only create/edit
    // dialogs should lock background scrolling; mobile refresh is handled by
    // the task-view pull gesture because this workspace is fixed to the viewport.
    const modalOpen = showCreate() || editing()
    if (!modalOpen) {
      if (!selected()) return
      const previousOverflow = document.body.style.overflow
      document.body.style.overflow = "auto"
      onCleanup(() => { document.body.style.overflow = previousOverflow })
      return
    }
    const previousOverflow = document.body.style.overflow
    const previousPaddingRight = document.body.style.paddingRight
    const scrollbarWidth = window.innerWidth - document.documentElement.clientWidth
    document.body.style.overflow = "hidden"
    if (scrollbarWidth > 0) document.body.style.paddingRight = `${scrollbarWidth}px`
    onCleanup(() => {
      document.body.style.overflow = previousOverflow
      document.body.style.paddingRight = previousPaddingRight
    })
  })

  const refresh = async () => {
    setLoading(true)
    setError("")
    try {
      const [taskResult, projectResult, activityResult, runtimeResult, healthResult] = await Promise.all([
        request<{ tasks: Task[] }>("/api/tasks", props.csrfToken),
        request<{ projects: Project[] }>("/api/projects", props.csrfToken),
        request<{ activities: ActivityEvent[] }>("/api/activity", props.csrfToken),
        request<{ runtime: RuntimeView; settings?: SavedRuntimeSettings; defaultModel?: ModelReference }>("/api/runtime", props.csrfToken),
        request<HealthView>("/api/health", props.csrfToken),
      ])
      setTasks(taskResult.tasks)
      setProjects(projectResult.projects)
      setActivities(activityResult.activities)
      setRuntimeStatus(runtimeResult.runtime)
      setDefaultModel(runtimeResult.defaultModel)
      setModelSelection(runtimeResult.defaultModel ? JSON.stringify(runtimeResult.defaultModel) : "")
      setSavedRuntimeSettings(runtimeResult.settings)
      setHealthInfo(healthResult)
      if (runtimeResult.settings) {
        setRuntimeMode(runtimeResult.settings.mode)
        setRuntimeExecutable(runtimeResult.settings.executable ?? "")
        setRuntimeEndpoint(runtimeResult.settings.endpoint ?? "http://127.0.0.1:4096")
        setRuntimeUsername(runtimeResult.settings.username ?? "opencode")
      }
      props.onRuntimeChange(runtimeResult.runtime)
      if (runtimeResult.runtime.status === "connected") {
        try {
          const catalog = await request<{ models: ModelOption[]; openCodeDefaultModel?: ModelReference }>("/api/runtime/models", props.csrfToken)
          setAvailableModels(catalog.models)
          setOpenCodeDefaultModel(catalog.openCodeDefaultModel)
        } catch (cause) { setModelError(cause instanceof Error ? cause.message : "Model catalog could not be loaded.") }
      } else {
        setAvailableModels([])
        setOpenCodeDefaultModel(undefined)
      }
      if (projectFilter() && !projectResult.projects.some((project) => normalizeProjectDirectory(project.directory) === normalizeProjectDirectory(projectFilter()))) setProjectFilter("")
      if (selected()) setSelected(taskResult.tasks.find((task) => task.id === selected()!.id))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not load workspace data.")
    } finally { setLoading(false) }
  }
  void refresh()

  const refreshOperationalStatus = async () => {
    try {
      const [runtimeResult, healthResult] = await Promise.all([
        request<{ runtime: RuntimeView; settings?: SavedRuntimeSettings }>("/api/runtime", props.csrfToken),
        request<HealthView>("/api/health", props.csrfToken),
      ])
      setRuntimeStatus(runtimeResult.runtime); props.onRuntimeChange(runtimeResult.runtime)
      setSavedRuntimeSettings(runtimeResult.settings); setHealthInfo(healthResult)
    } catch { /* the shell's local-server health indicator handles server loss */ }
  }
  createEffect(() => {
    void refreshOperationalStatus()
    const interval = window.setInterval(() => void refreshOperationalStatus(), 2_000)
    onCleanup(() => window.clearInterval(interval))
  })

  const saveDefaultModel = async () => {
    setModelBusy(true); setModelError("")
    try {
      const selectedModel = modelSelection() ? JSON.parse(modelSelection()) as ModelReference : null
      const result = await request<{ defaultModel?: ModelReference }>("/api/runtime/model-settings", props.csrfToken, "PUT", { defaultModel: selectedModel })
      setDefaultModel(result.defaultModel)
      setModelSelection(result.defaultModel ? JSON.stringify(result.defaultModel) : "")
    } catch (cause) { setModelError(cause instanceof Error ? cause.message : "Default model could not be saved.") }
    finally { setModelBusy(false) }
  }
  createEffect(on(() => {
    const task = selected()
    return task ? `${task.id}:${task.sessionID ?? ""}` : ""
  }, () => {
    const task = selected()
    if (!task?.sessionID) { setTaskMessages([]); setConversationPersistence(undefined); setLiveProgress(""); setLiveProgressActive(false); setLiveMessage(undefined); return }
    let active = true
    let initialConversationLoaded = false
    let latestConversationRequest = 0
    const stream = new EventSource(`/api/tasks/${encodeURIComponent(task.id)}/events`)
    stream.addEventListener("progress", (raw) => {
      if (!active) return
      try {
        const event = JSON.parse((raw as MessageEvent<string>).data) as { type: string; properties?: Record<string, unknown> }
        const properties = event.properties ?? {}
        const messageId = typeof properties.assistantMessageID === "string" ? properties.assistantMessageID : undefined
        if (event.type === "session.execution.started") { setLiveExecutionStarted(true); setLiveProgress("OpenCode execution started…"); setLiveProgressActive(true) }
        else if (event.type === "session.step.started") { setLiveExecutionStarted(true); setLiveProgress("OpenCode is analyzing and processing the request…"); setLiveProgressActive(true) }
        else if (event.type === "session.text.delta" && messageId && typeof properties.delta === "string") {
          setLiveExecutionStarted(true)
          setLiveProgress("Generating response…")
          setLiveProgressActive(true)
          setLiveMessage((current) => current?.id === messageId
            ? { ...current, text: current.text + properties.delta as string }
            : { id: messageId, text: properties.delta as string, createdAt: Date.now() })
          scheduleLatestMessageScroll()
        } else if (event.type === "session.tool.input.started") {
          setLiveExecutionStarted(true)
          setLiveProgress(`Running tool: ${typeof properties.name === "string" ? properties.name : "tool"}…`)
          setLiveProgressActive(true)
          void loadConversation()
        } else if (event.type === "session.tool.success") { setLiveProgress("Tool completed · syncing result…"); setLiveProgressActive(true); void loadConversation() }
        else if (event.type === "session.tool.failed") { setLiveProgress("A tool failed · syncing result…"); setLiveProgressActive(true); void loadConversation() }
        else if (event.type === "session.tool.progress") { void loadConversation() }
        else if (event.type === "session.message.content.updated") { void loadConversation() }
        else if (event.type === "session.retry.scheduled") { setLiveProgress("OpenCode đang thử lại sau sự cố tạm thời…"); setLiveProgressActive(true) }
        else if (event.type === "session.step.ended") { setLiveProgress("Finalizing response…"); setLiveProgressActive(true) }
        else if (event.type === "session.execution.succeeded" || event.type === "session.idle") {
          setLiveProgress("Execution completed · syncing history…")
          void loadConversation().finally(() => { setLiveProgress("Response received from OpenCode."); setLiveProgressActive(false) })
        } else if (event.type === "session.execution.failed") { setLiveProgress("OpenCode execution failed."); setLiveProgressActive(false) }
        else if (event.type === "session.execution.interrupted") { setLiveProgress("OpenCode execution interrupted."); setLiveProgressActive(false) }
      } catch { /* Ignore malformed events; the persisted conversation remains authoritative. */ }
    })
    stream.onerror = () => { if (active && stream.readyState === EventSource.CONNECTING) { setLiveProgress("Mất kết nối cập nhật trực tiếp · đang kết nối lại…"); setLiveProgressActive(true) } }
    const loadConversation = async () => {
      const requestId = ++latestConversationRequest
      try {
        const detail = await request<{ task: Task; messages: TaskMessage[]; activity: ActivityEvent[]; persistence?: ConversationPersistenceView }>(`/api/tasks/${task.id}`, props.csrfToken)
        if (!active || requestId !== latestConversationRequest) return
        setConversationError("")
        setTaskMessages(detail.messages)
        setConversationPersistence(detail.persistence)
        if (isLiveAssistantMessagePersisted(detail.messages, liveMessage())) setLiveMessage(undefined)
        // Keep following the active turn as tool calls/results are materialized
        // by the transcript refresh. Scrolling only on the user's submit or on
        // text deltas leaves the viewport parked above newly-added tool parts.
        if (liveProgressActive() && conversationAutoFollow) scheduleLatestMessageScroll()
        if (!initialConversationLoaded) {
          initialConversationLoaded = true
          scheduleLatestMessageScroll()
        }
        const currentTask = selected()
        if (currentTask && (currentTask.updatedAt !== detail.task.updatedAt || currentTask.column !== detail.task.column || currentTask.lastError !== detail.task.lastError)) {
          setSelected(detail.task)
        }
        setTasks((current) => current.map((item) => item.id === detail.task.id ? detail.task : item))
      } catch (cause) {
        if (active) setConversationError(cause instanceof Error ? cause.message : "OpenCode conversation could not be loaded.")
      }
    }
    void loadConversation()
    const interval = window.setInterval(() => void loadConversation(), 3_000)
    const runtimeInterval = window.setInterval(() => {
      void request<{ runtime: RuntimeView }>("/api/runtime", props.csrfToken).then(({ runtime }) => {
        if (active && runtime.status !== "connected" && liveProgressActive()) {
          setLiveProgress("OpenCode disconnected · check the runtime in Settings.")
          setLiveProgressActive(false)
        }
      }).catch(() => {
        if (active && liveProgressActive()) {
          setLiveProgress("Cannot verify OpenCode connection · reconnecting…")
          setLiveProgressActive(false)
        }
      })
    }, 5_000)
    onCleanup(() => { active = false; stream.close(); window.clearInterval(interval); window.clearInterval(runtimeInterval) })
  }))

  const discoverRuntimeProjects = async () => {
    setDiscoveryBusy(true); setError("")
    try {
      const result = await request<{ projects: Array<{ directory: string; name?: string }> }>("/api/projects/discover", props.csrfToken)
      setDiscoveredProjects(result.projects)
    } catch (cause) { setError(cause instanceof Error ? cause.message : "OpenCode projects could not be discovered.") }
    finally { setDiscoveryBusy(false) }
  }
  createEffect(() => { if (props.route === "/projects" && runtimeStatus().status === "connected") void discoverRuntimeProjects() })
  const importRuntimeProject = async (directory: string) => {
    setDiscoveryBusy(true); setError("")
    try {
      await request("/api/projects/import", props.csrfToken, "POST", { directory })
      const result = await request<{ projects: Project[] }>("/api/projects", props.csrfToken)
      setProjects(result.projects)
      await discoverRuntimeProjects()
    }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Project could not be imported.") }
    finally { setDiscoveryBusy(false) }
  }
  const isProjectRegistered = (directory: string) => projects().some((item) => normalizeProjectDirectory(item.directory) === normalizeProjectDirectory(directory))
  const filteredDiscoveredProjects = () => discoveredProjects().filter((project) => {
    const matchesQuery = `${project.name ?? ""} ${project.directory}`.toLowerCase().includes(discoveredQuery().trim().toLowerCase())
    const added = isProjectRegistered(project.directory)
    return matchesQuery && (discoveredFilter() === "all" || (discoveredFilter() === "added" ? added : !added))
  })

  const loadInbox = async () => {
    try {
      const result = await request<{ items: InboxItemView[]; unreadCount: number }>("/api/inbox", props.csrfToken)
      setInboxItems(result.items)
      props.onInboxCountChange(result.unreadCount ?? result.items.filter((item) => item.readAt === undefined).length)
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Inbox could not be loaded.") }
  }
  const filteredInboxItems = createMemo(() => inboxItems().filter((item) => {
    const matchesFilter = inboxFilter() === "all"
      || (inboxFilter() === "unread" ? item.readAt === undefined
        : inboxFilter() === "issues" ? item.kind !== "permission" && item.kind !== "question"
          : item.kind === inboxFilter())
    const query = inboxQuery().trim().toLowerCase()
    const matchesQuery = !query || `${item.title} ${item.task.title} ${item.task.projectDirectory} ${item.kind} ${"reason" in item ? item.reason : ""}`.toLowerCase().includes(query)
    return matchesFilter && matchesQuery
  }))
  const inboxUnreadCount = () => inboxItems().filter((item) => item.readAt === undefined).length
  const markInboxItemRead = async (id: string) => {
    const item = inboxItems().find((candidate) => candidate.id === id)
    if (!item || item.readAt !== undefined) return
    const readAt = Date.now()
    setInboxItems((current) => current.map((candidate) => candidate.id === id ? { ...candidate, readAt } : candidate))
    props.onInboxCountChange(Math.max(0, inboxItems().filter((candidate) => candidate.readAt === undefined).length))
    try { await request(`/api/inbox/${encodeURIComponent(id)}/read`, props.csrfToken, "POST") }
    catch {
      setInboxItems((current) => current.map((candidate) => candidate.id === id ? { ...candidate, readAt: undefined } : candidate))
      props.onInboxCountChange(inboxItems().filter((candidate) => candidate.readAt === undefined).length)
    }
  }
  const observeInboxItem = (element: HTMLElement, id: string) => {
    if (typeof IntersectionObserver === "undefined") { void markInboxItemRead(id); return }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting && entry.intersectionRatio >= 0.5)) {
        observer.disconnect()
        void markInboxItemRead(id)
      }
    }, { threshold: 0.5 })
    observer.observe(element)
  }
  createEffect(() => {
    void loadInbox()
    const interval = window.setInterval(() => void loadInbox(), 5_000)
    onCleanup(() => window.clearInterval(interval))
  })

  const respondPermission = async (id: string, response: "once" | "always" | "reject") => {
    setRuntimeBusy(true); setError("")
    try { await request(`/api/inbox/permissions/${encodeURIComponent(id)}/reply`, props.csrfToken, "POST", { response }); await loadInbox(); await refresh() }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Permission response failed.") }
    finally { setRuntimeBusy(false) }
  }
  const respondQuestion = async (event: SubmitEvent, item: Extract<AttentionItem, { kind: "question" }>) => {
    event.preventDefault()
    const fields = Array.from((event.currentTarget as HTMLFormElement).querySelectorAll<HTMLInputElement | HTMLSelectElement>("[data-answer]"))
    setRuntimeBusy(true); setError("")
    try {
      await request(`/api/inbox/questions/${encodeURIComponent(item.question.id)}/reply`, props.csrfToken, "POST", { answers: fields.map((field) => [field.value]) })
      await loadInbox(); await refresh()
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Question response failed.") }
    finally { setRuntimeBusy(false) }
  }
  const openAttentionTask = (item: AttentionItem) => {
    setSelected(tasks().find((task) => task.id === item.task.id))
    props.onNavigate("/board")
  }

  const filteredTasks = createMemo(() => applyTaskFilters(tasks(), projectFilter() || undefined, query()))
  const grouped = createMemo(() => groupTasks(filteredTasks()))
  const resetTaskForm = (task?: Task) => {
    setFormTitle(task?.title ?? "")
    setFormDescription(task?.description ?? "")
    setFormProject(task?.projectDirectory ?? (projectFilter() || projects()[0]?.directory || ""))
    setFormProjectName(task?.projectName ?? projects().find((project) => project.directory === (task?.projectDirectory ?? formProject()))?.name ?? "")
    setFormAgent(task?.agent ?? "build")
    setFormProvider(task?.model?.providerID ?? "")
    setFormModel(task?.model?.id ?? "")
  }
  const openCreate = () => { resetTaskForm(); setTaskFormError(""); setSelected(undefined); setShowCreate(true) }
  const openEdit = () => { if (!selected()) return; resetTaskForm(selected()); setTaskFormError(""); setEditing(true) }
  const saveTask = async (event: SubmitEvent) => {
    event.preventDefault()
    setSaving(true); setTaskFormError("")
    try {
      const body = {
        title: formTitle(), description: formDescription(), projectDirectory: formProject(),
        projectName: formProjectName(), agent: formAgent(),
        model: formProvider().trim() && formModel().trim() ? { providerID: formProvider().trim(), id: formModel().trim() } : null,
      }
      if (editing() && selected()) {
        await request(`/api/tasks/${selected()!.id}`, props.csrfToken, "PATCH", body)
      } else {
        await request("/api/tasks", props.csrfToken, "POST", body)
      }
      setEditing(false); setShowCreate(false); await refresh()
    } catch (cause) { setTaskFormError(cause instanceof Error ? cause.message : "Task could not be saved.") }
    finally { setSaving(false) }
  }
  const moveTask = async (task: Task, column: TaskColumn) => {
    if (column === "doing" || column === task.column) return
    try {
      await request(`/api/tasks/${task.id}`, props.csrfToken, "PATCH", { column })
      await refresh()
    } catch (cause) { setTaskActionError(cause instanceof Error ? cause.message : "Task status could not be changed.") }
  }
  const deleteSelected = async () => {
    const task = selected()
    if (!task || !window.confirm(`Delete “${task.title}”? This cannot be undone.`)) return
    try { await request(`/api/tasks/${task.id}`, props.csrfToken, "DELETE"); setSelected(undefined); await refresh() }
    catch (cause) { setTaskActionError(cause instanceof Error ? cause.message : "Task could not be deleted.") }
  }
  const saveProject = async (event: SubmitEvent) => {
    event.preventDefault(); setSaving(true); setError("")
    try {
      await request("/api/projects", props.csrfToken, "POST", { name: projectName(), directory: projectDirectory() })
      setProjectName(""); setProjectDirectory(""); await refresh()
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Project could not be added.") }
    finally { setSaving(false) }
  }
  const chooseProjectFolder = async () => {
    setFolderPickerBusy(true); setError("")
    try {
      const result = await request<{ path: string }>(`/api/filesystem/pick-folder?path=${encodeURIComponent(projectDirectory())}`, props.csrfToken)
      if (!result?.path) return
      setProjectDirectory(result.path)
      if (!projectName().trim()) setProjectName(result.path.split("\\").filter(Boolean).at(-1) ?? result.path)
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Windows folder picker could not be opened.") }
    finally { setFolderPickerBusy(false) }
  }

  const connectRuntime = async (event: SubmitEvent) => {
    event.preventDefault(); setRuntimeBusy(true); setError(""); setRuntimeActionError("")
    try {
      const body = runtimeMode() === "managed"
        ? { mode: "managed", executable: runtimeExecutable() }
        : { mode: "external", endpoint: runtimeEndpoint(), username: runtimeUsername(), password: runtimePassword() }
      const result = await request<{ runtime: RuntimeView }>("/api/runtime/connect", props.csrfToken, "POST", body)
      setRuntimeStatus(result.runtime); props.onRuntimeChange(result.runtime); setRuntimePassword("")
      await refresh()
    } catch (cause) { setRuntimeActionError(cause instanceof Error ? cause.message : "OpenCode could not be connected.") }
    finally { setRuntimeBusy(false) }
  }
  const disconnectRuntime = async () => {
    setRuntimeBusy(true); setError("")
    try {
      const result = await request<{ runtime: RuntimeView }>("/api/runtime/disconnect", props.csrfToken, "POST")
      setRuntimeStatus(result.runtime); props.onRuntimeChange(result.runtime); await refresh()
    } catch (cause) { setError(cause instanceof Error ? cause.message : "OpenCode could not be disconnected.") }
    finally { setRuntimeBusy(false) }
  }
  const reconnectRuntime = async () => {
    setRuntimeBusy(true); setError(""); setRuntimeActionError("")
    try {
      const result = await request<{ runtime: RuntimeView }>("/api/runtime/reconnect", props.csrfToken, "POST", {})
      setRuntimeStatus(result.runtime); props.onRuntimeChange(result.runtime); await refresh()
    } catch (cause) { setRuntimeActionError(cause instanceof Error ? cause.message : "OpenCode could not be reconnected.") }
    finally { setRuntimeBusy(false) }
  }
  const downloadBackup = async () => {
    setBackupBusy(true); setError(""); setBackupNotice("")
    try {
      const response = await fetch("/api/backup", { credentials: "same-origin", headers: { accept: "application/vnd.foreman.backup" } })
      if (!response.ok) throw new Error(`Backup failed (${response.status})`)
      const blob = await response.blob()
      const url = URL.createObjectURL(blob)
      const link = document.createElement("a")
      link.href = url; link.download = `foreman-backup-${new Date().toISOString().replaceAll(":", "-")}.fbackup`
      document.body.append(link); link.click(); link.remove(); URL.revokeObjectURL(url)
      setBackupNotice("Verified backup downloaded. Keep it somewhere separate from this computer.")
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Backup could not be created.") }
    finally { setBackupBusy(false) }
  }
  const previewBackupRestore = async (event: Event) => {
    const input = event.currentTarget as HTMLInputElement
    const file = input.files?.[0]
    if (!file) return
    setBackupBusy(true); setError(""); setBackupNotice(""); setRestorePreview(undefined)
    try {
      const response = await fetch("/api/backup/preview", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/vnd.foreman.backup", "x-csrf-token": props.csrfToken }, body: file })
      const payload = await response.json() as { preview?: BackupPreview; error?: { message?: string } }
      if (!response.ok || !payload.preview) throw new Error(payload.error?.message || `Restore preview failed (${response.status})`)
      setRestorePreview(payload.preview)
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Backup could not be validated.") }
    finally { setBackupBusy(false); input.value = "" }
  }
  const confirmBackupRestore = async () => {
    const preview = restorePreview()
    if (!preview) return
    const confirmed = window.confirm(`Restore this backup from ${new Date(preview.manifest.createdAt).toLocaleString()}?\n\nIt will replace all current Foreman tasks, projects, activity and execution history. ${preview.counts.tasks} tasks, ${preview.counts.projects} projects, ${preview.counts.activities} activity records and ${preview.counts.executionEvents ?? 0} execution events will be restored. OpenCode connection settings are not included. Disconnect OpenCode and ensure no task is actively running before continuing.`)
    if (!confirmed) return
    setBackupBusy(true); setError(""); setBackupNotice("")
    try {
      await request("/api/backup/restore", props.csrfToken, "POST", { token: preview.token })
      setRestorePreview(undefined)
      setBackupNotice("Restore completed. Your previous database was retained as a rollback copy.")
      await refresh()
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Restore could not be completed.") }
    finally { setBackupBusy(false) }
  }
  const startSelected = async () => {
    const task = selected(); if (!task) return
    setRuntimeBusy(true); setTaskActionError("")
    try {
      const { result } = await request<{ result: { kind: string; error?: string } }>(`/api/tasks/${task.id}/start`, props.csrfToken, "POST", {})
      if (result.kind === "prompt-failed") setTaskActionError(`Session created, but the initial prompt failed: ${result.error}. Use Resend prompt to retry in the same session.`)
      await refresh()
    } catch (cause) { setTaskActionError(cause instanceof Error ? cause.message : "Task could not be started.") }
    finally { setRuntimeBusy(false) }
  }
  const recoverStartClaim = async () => {
    const task = selected()
    if (!task?.startPending || !window.confirm("Only continue after inspecting OpenCode and confirming that no session was created. Clear this reservation so the task can be started again?")) return
    setRuntimeBusy(true); setTaskActionError("")
    try {
      await request(`/api/tasks/${task.id}/recover-start`, props.csrfToken, "POST", { confirmedNoSession: true })
      await refresh()
    } catch (cause) { setTaskActionError(cause instanceof Error ? cause.message : "Start recovery could not be completed.") }
    finally { setRuntimeBusy(false) }
  }
  const resendPrompt = async () => {
    const task = selected(); if (!task) return
    setRuntimeBusy(true); setTaskActionError("")
    try {
      const { result } = await request<{ result: { kind: string; error?: string } }>(`/api/tasks/${task.id}/resend`, props.csrfToken, "POST", {})
      if (result.kind === "prompt-failed") setTaskActionError(`Prompt resend failed: ${result.error}`)
      await refresh()
    } catch (cause) { setTaskActionError(cause instanceof Error ? cause.message : "Prompt could not be resent.") }
    finally { setRuntimeBusy(false) }
  }
  const sendFollowUp = async (event: SubmitEvent) => {
    event.preventDefault()
    const task = selected(); if (!task || !followUpText().trim()) return
    const text = followUpText().trim()
    // A follow-up is a new conversation turn. Move the transcript to its tail
    // immediately, rather than waiting for OpenCode's first SSE delta (which
    // may arrive noticeably later or not at all when the request fails).
    conversationAutoFollow = true
    scheduleLatestMessageScroll()
    setRuntimeBusy(true); setError("")
    setLiveMessage(undefined)
    setLiveExecutionStarted(false)
    setLiveProgress("Sending request to OpenCode…")
    setLiveProgressActive(true)
    try {
      const model = followUpModel() ? JSON.parse(followUpModel()) as ModelReference : undefined
      await request(`/api/tasks/${task.id}/follow-up`, props.csrfToken, "POST", { text, ...(model ? { model } : {}) })
      if (!liveExecutionStarted()) setLiveProgress("Request sent · waiting for OpenCode to start…")
      setFollowUpText("")
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Follow-up could not be sent."
      setLiveProgress(`Could not send request: ${message}`)
      setLiveProgressActive(false)
    }
    finally { setRuntimeBusy(false) }
  }

  const heading = () => props.route === "/board" ? "Board" : props.route === "/projects" ? "Projects" : props.route === "/activity" ? "Activity" : props.route === "/inbox" ? "Inbox" : "Settings"
  return <>
    <div class="page-heading">
      <div><p class="eyebrow">LOCAL WORKSPACE</p><h1>{heading()}</h1><p class="page-description">{props.route === "/board" ? "Plan and track work by task, not by chat session." : props.route === "/projects" ? "Projects are local folders that organize your tasks." : props.route === "/activity" ? "A safe, local history of changes in your workspace." : props.route === "/inbox" ? "Runtime attention items will appear here when execution is connected." : "Configure how Foreman works on this machine."}</p></div>
      <Show when={props.route === "/board"}><div class="heading-actions"><span class="runtime-pill"><span class={`status-dot ${runtimeStatus().status === "connected" ? "status-online" : "status-muted"}`}/>{runtimeStatus().status === "connected" ? `OpenCode ${runtimeStatus().version ?? "connected"}` : `OpenCode ${runtimeStatus().status}`}</span><Show when={runtimeStatus().status !== "connected"}><button class="button button-quiet" onClick={() => props.onNavigate("/settings")}>Connect</button></Show><button class="button button-primary" onClick={openCreate}>＋ New task</button></div></Show>
    </div>
    <Show when={error()}><div class="workspace-alert" role="alert"><span>{error()}</span><button class="icon-button" aria-label="Dismiss error" onClick={() => setError("")}>×</button></div></Show>
    <Show when={loading()}><div class="workspace-state" aria-live="polite"><div class="loader"/><p>Loading your workspace…</p></div></Show>
    <Show when={!loading() && props.route === "/board"}>
      <section class="board-toolbar" aria-label="Board filters">
        <label class="search-field"><span aria-hidden="true">⌕</span><input aria-label="Search tasks" placeholder="Search tasks…" value={query()} onInput={(event) => setQuery(event.currentTarget.value)}/></label>
        <label class="filter-field"><span>Project</span><select aria-label="Filter by project" value={projectFilter()} onChange={(event) => setProjectFilter(event.currentTarget.value)}><option value="">All projects</option><For each={projects()}>{(project) => <option value={project.directory}>{project.name}</option>}</For></select></label>
        <span class="board-total">{filteredTasks().length} {filteredTasks().length === 1 ? "task" : "tasks"}</span>
      </section>
      <Show when={tasks().length === 0}><section class="workspace-empty"><div class="empty-symbol">＋</div><h2>Your board starts with a task</h2><p>Create a task and choose the local project it belongs to. You can organize work while OpenCode is disconnected.</p><button class="button button-primary" onClick={openCreate}>Create your first task</button></section></Show>
      <Show when={tasks().length > 0 && filteredTasks().length === 0}><section class="workspace-empty compact"><h2>No matching tasks</h2><p>Try another search term or clear the project filter.</p><button class="text-button" onClick={() => { setQuery(""); setProjectFilter("") }}>Clear filters</button></section></Show>
      <Show when={filteredTasks().length > 0}>
        <section class="kanban-board" aria-label="Task board">
          <For each={columns}>{(column) => <section class="kanban-column" aria-label={`${column.label} column`} onDragOver={(event) => event.preventDefault()} onDrop={(event) => { event.preventDefault(); const task = tasks().find((item) => item.id === dragged()); if (task) void moveTask(task, column.id); setDragged(undefined) }}>
            <header class="kanban-column-head"><div><span class={`column-dot dot-${column.id}`}/><h2>{column.label}</h2><span class="column-count">{grouped()[column.id].length}</span></div><p>{column.hint}</p></header>
            <div class="kanban-cards"><For each={grouped()[column.id]}>{(task) => <article class="task-card" draggable={column.id !== "doing"} onDragStart={() => setDragged(task.id)} onDragEnd={() => setDragged(undefined)}>
              <button class="task-card-open" onClick={() => { setSelected(task); setEditing(false) }}><span class="task-project">{projectLabel(task)}</span><strong>{task.title}</strong><Show when={task.description}><p>{task.description}</p></Show><span class="task-card-meta"><span>{task.agent || "build"}</span><span>{formatDate(task.updatedAt)}</span></span></button>
              <label class="task-move-label"><span class="sr-only">Move {task.title}</span><select aria-label={`Move ${task.title}`} disabled={task.column === "doing"} value={task.column} onChange={(event) => void moveTask(task, event.currentTarget.value as TaskColumn)}><option value="todo">Todo</option><option value="ready">Ready</option><option value="doing" disabled>Doing · runtime</option><option value="done">Done</option></select></label>
            </article>}</For><Show when={grouped()[column.id].length === 0}><div class="column-empty">No tasks</div></Show></div>
            <Show when={column.id === "todo"}><button class="add-task-inline" onClick={openCreate}>＋ Add task</button></Show>
          </section>}</For>
        </section>
      </Show>
    </Show>

    <Show when={!loading() && props.route === "/projects"}>
      <section class="projects-overview" aria-label="Project overview">
        <div class="projects-overview-head"><div><p class="eyebrow">YOUR WORKSPACES</p><h2>Everything starts with a project</h2><p>Keep each codebase in one place, then jump straight into its tasks.</p></div><button class="button button-primary" onClick={() => document.getElementById("project-create")?.scrollIntoView({ behavior: "smooth", block: "center" })}>＋ Add project</button></div>
        <div class="project-metrics"><article><span>Projects</span><strong>{projects().length}</strong></article><article><span>Total tasks</span><strong>{tasks().length}</strong></article><article><span>In progress</span><strong>{tasks().filter((task) => task.column === "doing").length}</strong></article><article><span>Completed</span><strong>{tasks().filter((task) => task.column === "done").length}</strong></article></div>
      </section>
      <section class="projects-toolbar" aria-label="Project controls"><label class="search-field"><span aria-hidden="true">⌕</span><input aria-label="Search projects" placeholder="Search by project name or folder…" value={projectQuery()} onInput={(event) => setProjectQuery(event.currentTarget.value)}/></label><span>{projects().filter((project) => `${project.name} ${project.directory}`.toLowerCase().includes(projectQuery().trim().toLowerCase())).length} projects</span></section>
      <section class="project-list project-grid" aria-label="Your projects"><Show when={projects().length === 0}><div class="workspace-empty compact"><div class="empty-symbol">⌘</div><h2>No projects yet</h2><p>Add a local folder or import one from OpenCode. You can also create a task and its project will be registered automatically.</p><button class="button button-primary" onClick={() => document.getElementById("project-create")?.scrollIntoView({ behavior: "smooth", block: "center" })}>Add your first project</button></div></Show><Show when={projects().length > 0 && !projects().some((project) => `${project.name} ${project.directory}`.toLowerCase().includes(projectQuery().trim().toLowerCase()))}><div class="workspace-empty compact"><h2>No projects found</h2><p>Try a different name or folder path.</p><button class="text-button" onClick={() => setProjectQuery("")}>Clear search</button></div></Show><For each={projects().filter((project) => `${project.name} ${project.directory}`.toLowerCase().includes(projectQuery().trim().toLowerCase()))}>{(project) => { const linkedTasks = () => tasks().filter((task) => normalizeProjectDirectory(task.projectDirectory) === normalizeProjectDirectory(project.directory)); return <article class="project-card"><header><div class="project-card-icon">⌘</div><span class="project-card-count">{linkedTasks().length} {linkedTasks().length === 1 ? "task" : "tasks"}</span></header><h3>{project.name}</h3><p class="project-card-path" title={project.directory}>{project.directory}</p><div class="project-progress" aria-label={`${linkedTasks().filter((task) => task.column === "done").length} of ${linkedTasks().length} tasks completed`}><span style={{ width: `${linkedTasks().length ? linkedTasks().filter((task) => task.column === "done").length / linkedTasks().length * 100 : 0}%` }}/></div><div class="project-card-stats"><span><i class="project-status-dot todo"/>{linkedTasks().filter((task) => task.column === "todo").length} Todo</span><span><i class="project-status-dot doing"/>{linkedTasks().filter((task) => task.column === "doing").length} Active</span><span><i class="project-status-dot done"/>{linkedTasks().filter((task) => task.column === "done").length} Done</span></div><footer><button class="button button-quiet" onClick={() => { setProjectFilter(project.directory); props.onNavigate("/board") }}>Open tasks <span aria-hidden="true">→</span></button><span>Updated {formatDate(Math.max(project.updatedAt, ...linkedTasks().map((task) => task.updatedAt)))}</span></footer></article> }}</For></section>
      <section class="project-tools">
        <details class="project-tool-disclosure" id="project-create"><summary><span><strong>Add a local project</strong><small>Register a folder on this Windows PC</small></span><span class="project-disclosure-action">＋ Add manually</span></summary><form onSubmit={saveProject}><label>Project name<input required maxlength="120" value={projectName()} onInput={(event) => setProjectName(event.currentTarget.value)} placeholder="My application"/></label><div class="project-folder-field"><label for="project-directory-input">Project folder</label><div class="project-folder-input"><input id="project-directory-input" required aria-label="Absolute folder path" value={projectDirectory()} onInput={(event) => setProjectDirectory(event.currentTarget.value)} placeholder="C:\\work\\my-app"/><button class="button button-quiet" type="button" disabled={folderPickerBusy()} onClick={() => void chooseProjectFolder()}>{folderPickerBusy() ? "Opening Windows…" : "Browse…"}</button></div><small class="form-note">Opens the Windows folder selection dialog on the PC running Foreman.</small></div><button class="button button-primary" type="submit" disabled={saving()}>{saving() ? "Adding…" : "Add project"}</button></form></details>
        <Show when={runtimeStatus().status === "connected"}><details class="project-tool-disclosure project-import-disclosure"><summary><span><strong>Import from OpenCode</strong><small>Reuse folders already known to your connected runtime</small></span><span class="project-disclosure-action">{discoveredProjects().length} found · {discoveredProjects().filter((project) => !isProjectRegistered(project.directory)).length} available</span></summary><div class="runtime-project-panel"><div class="section-heading"><div><h3>OpenCode projects</h3><p>Importing only registers the folder in Foreman. It does not modify OpenCode.</p></div><button class="button button-quiet" disabled={discoveryBusy()} onClick={() => void discoverRuntimeProjects()}>{discoveryBusy() ? "Refreshing…" : "↻ Refresh"}</button></div><div class="project-import-controls"><label class="search-field"><span aria-hidden="true">⌕</span><input aria-label="Search OpenCode projects" placeholder="Search project name or folder…" value={discoveredQuery()} onInput={(event) => setDiscoveredQuery(event.currentTarget.value)}/></label><div class="project-import-filters" role="group" aria-label="Filter OpenCode projects"><button type="button" classList={{ active: discoveredFilter() === "all" }} onClick={() => setDiscoveredFilter("all")}>All <span>{discoveredProjects().length}</span></button><button type="button" classList={{ active: discoveredFilter() === "available" }} onClick={() => setDiscoveredFilter("available")}>Available <span>{discoveredProjects().filter((project) => !isProjectRegistered(project.directory)).length}</span></button><button type="button" classList={{ active: discoveredFilter() === "added" }} onClick={() => setDiscoveredFilter("added")}>Added <span>{discoveredProjects().filter((project) => isProjectRegistered(project.directory)).length}</span></button></div></div><Show when={discoveryBusy() && discoveredProjects().length === 0}><p class="form-note">Loading projects from OpenCode…</p></Show><Show when={!discoveryBusy() && discoveredProjects().length === 0}><div class="project-import-empty"><strong>No projects discovered</strong><span>OpenCode has not returned any known project folders yet.</span></div></Show><Show when={discoveredProjects().length > 0 && filteredDiscoveredProjects().length === 0}><div class="project-import-empty"><strong>No matching projects</strong><span>Try another search or switch the filter.</span><button class="text-button" onClick={() => { setDiscoveredQuery(""); setDiscoveredFilter("all") }}>Clear filters</button></div></Show><div class="discovered-project-list"><For each={filteredDiscoveredProjects()}>{(project) => { const registered = () => isProjectRegistered(project.directory); return <article class={`discovered-project-row ${registered() ? "is-added" : "is-available"}`}><div class="discovered-project-copy"><span class="discovered-project-icon">⌘</span><div><strong>{project.name || project.directory.split(/[\\/]/).filter(Boolean).at(-1) || project.directory}</strong><span title={project.directory}>{project.directory}</span></div></div><button class={`button ${registered() ? "button-quiet" : "button-primary"}`} disabled={registered() || discoveryBusy()} onClick={() => void importRuntimeProject(project.directory)}>{registered() ? "✓ Added" : "＋ Add project"}</button></article> }}</For></div></div></details></Show>
      </section>
    </Show>

    <Show when={!loading() && props.route === "/activity"}>
      <section class="activity-list"><Show when={activities().length === 0}><div class="workspace-empty compact"><h2>No activity yet</h2><p>Task and project changes will be recorded here.</p></div></Show><For each={activities()}>{(activity) => <article class="activity-row"><span class="activity-mark"/><div><strong>{activity.summary}</strong><p>{activity.type.replaceAll(".", " · ")}</p></div><time>{formatDate(activity.occurredAt)}</time></article>}</For></section>
    </Show>
    <Show when={!loading() && props.route === "/inbox"}>
      <section class="inbox-overview" aria-label="Inbox overview">
        <div><p class="eyebrow">HUMAN IN THE LOOP</p><h2>What needs your decision?</h2><p>Review OpenCode requests, answer questions, and resolve execution issues in one place.</p></div>
        <div class="inbox-overview-stats"><div><strong>{inboxItems().length}</strong><span>Open items</span></div><div><strong>{inboxUnreadCount()}</strong><span>Unread</span></div><div><strong>{inboxItems().filter((item) => item.kind === "permission" || item.kind === "question").length}</strong><span>Need a decision</span></div></div>
      </section>
      <section class="inbox-controls" aria-label="Inbox filters">
        <label class="search-field"><span aria-hidden="true">⌕</span><input aria-label="Search inbox" placeholder="Search task, project or message…" value={inboxQuery()} onInput={(event) => setInboxQuery(event.currentTarget.value)}/></label>
        <div class="inbox-filter-tabs" role="group" aria-label="Filter inbox items">
          <button classList={{ active: inboxFilter() === "all" }} onClick={() => setInboxFilter("all")}>All <span>{inboxItems().length}</span></button>
          <button classList={{ active: inboxFilter() === "unread" }} onClick={() => setInboxFilter("unread")}>Unread <span>{inboxUnreadCount()}</span></button>
          <button classList={{ active: inboxFilter() === "permission" }} onClick={() => setInboxFilter("permission")}>Permissions <span>{inboxItems().filter((item) => item.kind === "permission").length}</span></button>
          <button classList={{ active: inboxFilter() === "question" }} onClick={() => setInboxFilter("question")}>Questions <span>{inboxItems().filter((item) => item.kind === "question").length}</span></button>
          <button classList={{ active: inboxFilter() === "issues" }} onClick={() => setInboxFilter("issues")}>Issues <span>{inboxItems().filter((item) => item.kind !== "permission" && item.kind !== "question").length}</span></button>
        </div>
        <button class="button button-quiet inbox-refresh" onClick={() => void loadInbox()}>↻ Refresh</button>
      </section>
      <Show when={inboxItems().length === 0}><section class="workspace-empty"><div class="empty-symbol">✓</div><h2>Nothing needs your attention</h2><p>Pending permissions, questions, and execution issues from linked OpenCode sessions will appear here.</p><Show when={runtimeStatus().status !== "connected"}><button class="text-button" onClick={() => props.onNavigate("/settings")}>Connect OpenCode →</button></Show></section></Show>
      <Show when={inboxItems().length > 0 && filteredInboxItems().length === 0}><section class="workspace-empty compact"><h2>No matching inbox items</h2><p>Try another search or filter.</p><button class="text-button" onClick={() => { setInboxQuery(""); setInboxFilter("all") }}>Clear filters</button></section></Show>
      <section class="inbox-list"><For each={filteredInboxItems()}>{(item) => <article ref={(element) => observeInboxItem(element, item.id)} class={`inbox-item ${item.readAt !== undefined ? "inbox-item-read" : "inbox-item-unread"}`}>
        <div class="inbox-item-head"><span class={`inbox-kind inbox-${item.kind}`}>{item.kind.replaceAll("-", " ")}</span><span class="inbox-read-state">{item.readAt !== undefined ? "Read" : "Unread"}</span><span class="inbox-project" title={item.task.projectDirectory}>{item.task.projectDirectory}</span></div>
        <h2>{item.title}</h2><p class="inbox-task-title">{item.task.title}</p>
        {item.kind === "permission" ? <div class="inbox-detail"><p>{typeof item.permission.metadata?.message === "string" ? item.permission.metadata.message : "OpenCode is requesting permission to perform an action."}</p><Show when={Array.isArray(item.permission.metadata?.resources)}><ul><For each={item.permission.metadata?.resources as string[]}>{(resource) => <li><code>{resource}</code></li>}</For></ul></Show><div class="inbox-actions"><button class="button button-primary" disabled={runtimeBusy()} onClick={() => void respondPermission(item.permission.id, "once")}>Allow once</button><button class="button button-quiet" disabled={runtimeBusy()} onClick={() => void respondPermission(item.permission.id, "always")}>Always allow</button><button class="button button-danger" disabled={runtimeBusy()} onClick={() => void respondPermission(item.permission.id, "reject")}>Reject</button></div></div> : null}
        {item.kind === "question" ? <form class="inbox-question-form" onSubmit={(event) => void respondQuestion(event, item)}><For each={item.question.questions}>{(question) => <label>{question.question}{question.options?.length ? <select data-answer required><option value="">Choose an answer</option><For each={question.options}>{(option) => <option value={option}>{option}</option>}</For></select> : <input data-answer required maxlength="2000" placeholder="Your answer"/>}</label>}</For><button class="button button-primary" type="submit" disabled={runtimeBusy()}>Send answers to OpenCode</button></form> : null}
        {"reason" in item ? <div class="inbox-detail"><p>{item.reason}</p><button class="button button-quiet" onClick={() => openAttentionTask(item)}>Open task context</button><Show when={item.kind === "runtime-unavailable"}><button class="text-button" onClick={() => props.onNavigate("/settings")}>Connection settings →</button></Show></div> : null}
      </article>}</For></section>
    </Show>
    <Show when={!loading() && props.route === "/settings"}>
      <div class="settings-stack">
        <section class="runtime-settings-panel">
          <div class="runtime-settings-intro">
            <div>
              <p class="eyebrow">PRIMARY INTEGRATION</p>
              <h2>{runtimeStatus().status === "connected" ? "OpenCode is connected" : "Connect OpenCode"}</h2>
              <p>{runtimeStatus().status === "connected" ? `OpenCode ${runtimeStatus().version ?? "2.4.x"} is ready. Foreman can now execute tasks.` : "Connect an OpenCode 2.4.x server to run tasks from Foreman. Your global CLI configuration will not be changed."}</p>
            </div>
            <span class={`runtime-status-chip ${runtimeStatus().status === "connected" ? "runtime-status-ready" : runtimeStatus().status === "stale" ? "runtime-status-warning" : "runtime-status-offline"}`}><span class="status-dot"/>{runtimeStatus().status === "connected" ? "Connected" : runtimeStatus().status === "stale" ? "Connection issue" : runtimeStatus().status === "connecting" ? "Connecting" : "Not connected"}</span>
          </div>
          <Show when={runtimeActionError() || (runtimeStatus().status !== "connected" && runtimeStatus().reason)}>
            <div class="runtime-error-card" role="alert">
              <strong>{(runtimeActionError() || runtimeStatus().reason || "").toLowerCase().includes("did not become healthy") ? "OpenCode did not finish starting" : "OpenCode connection needs attention"}</strong>
              <p>{(runtimeActionError() || runtimeStatus().reason || "").toLowerCase().includes("did not become healthy") ? "Foreman launched OpenCode, but its local server did not become ready in time. Check that OpenCode can start on this machine, then try connecting again." : "Foreman could not establish a healthy connection. Review the connection details and try again."}</p>
              <details><summary>Technical details</summary><code>{runtimeActionError() || runtimeStatus().reason}</code></details>
            </div>
          </Show>
          <Show when={savedRuntimeSettings()}>
            <div class="saved-runtime-note"><div><strong>Saved connection</strong><span>{savedRuntimeSettings()!.mode === "managed" ? `Managed · ${savedRuntimeSettings()!.executable || "opencode on PATH"}` : `External · ${savedRuntimeSettings()!.endpoint}`}</span><small>{savedRuntimeSettings()!.autoConnect ? "Foreman will try this connection automatically when it starts." : "Automatic connection is off."}{savedRuntimeSettings()!.credentialRequired ? " A password is required again because it is not saved." : ""}</small></div><Show when={runtimeStatus().status !== "connected"}><button class="button button-quiet" disabled={runtimeBusy() || savedRuntimeSettings()!.credentialRequired} onClick={() => void reconnectRuntime()}>{runtimeBusy() ? "Reconnecting…" : "Reconnect"}</button></Show></div>
          </Show>
          <Show when={runtimeStatus().status !== "connected"}>
            <div class="runtime-mode-picker" role="group" aria-label="Connection mode">
              <button type="button" class={`runtime-mode-option ${runtimeMode() === "managed" ? "active" : ""}`} aria-pressed={runtimeMode() === "managed"} onClick={() => setRuntimeMode("managed")}><strong>Managed</strong><span>Foreman starts and manages OpenCode for you.</span></button>
              <button type="button" class={`runtime-mode-option ${runtimeMode() === "external" ? "active" : ""}`} aria-pressed={runtimeMode() === "external"} onClick={() => setRuntimeMode("external")}><strong>External server</strong><span>Connect to an OpenCode server already running elsewhere.</span></button>
            </div>
            <form class="runtime-connect-form" onSubmit={connectRuntime}>
              <Show when={runtimeMode() === "managed"}><label>OpenCode executable path <span class="optional-label">Optional</span><input value={runtimeExecutable()} onInput={(event) => setRuntimeExecutable(event.currentTarget.value)} placeholder="opencode or full path to the executable"/><span class="form-note">Foreman checks the CLI version and can use the bundled OpenCode Desktop 2.4.x CLI if the PATH version is incompatible. It starts a private server and only stops the process it created.</span></label></Show>
              <Show when={runtimeMode() === "external"}><label>Server address<input required type="url" value={runtimeEndpoint()} onInput={(event) => setRuntimeEndpoint(event.currentTarget.value)} placeholder="http://127.0.0.1:4096"/><span class="form-note">Enter the base URL of an OpenCode server that is already running.</span></label><div class="runtime-credentials"><label>Username<input value={runtimeUsername()} onInput={(event) => setRuntimeUsername(event.currentTarget.value)}/></label><label>Password <span class="optional-label">Optional</span><input type="password" autocomplete="off" value={runtimePassword()} onInput={(event) => setRuntimePassword(event.currentTarget.value)} placeholder="Server password"/></label></div><span class="form-note">Credentials are stored only in the OS vault when supported. Otherwise, Foreman asks for the password again after restart.</span></Show>
              <div class="runtime-connect-actions"><button class="button button-primary" type="submit" disabled={runtimeBusy()}>{runtimeBusy() ? "Connecting…" : "Connect OpenCode"}</button><span>Requires OpenCode 2.4.x</span></div>
            </form>
          </Show>
          <Show when={runtimeStatus().status === "connected"}><div class="runtime-connected-note"><span class="status-dot status-online"/> Ready to execute. Foreman only starts a session when you explicitly start a Ready task.<button class="button button-quiet" disabled={runtimeBusy()} onClick={() => void disconnectRuntime()}>Disconnect</button></div></Show>
          <section class="model-settings" aria-label="Model preferences">
            <div><p class="eyebrow">TASK DEFAULTS</p><h3>Default model for new tasks</h3><p>Used for new tasks unless a task has its own model override.</p></div>
            <label>Foreman default model
              <select aria-label="Foreman default model" value={modelSelection()} disabled={runtimeStatus().status !== "connected" || modelBusy()} onChange={(event) => setModelSelection(event.currentTarget.value)}>
                <option value="">Use OpenCode default</option>
                <Show when={defaultModel() && !availableModels().some((model) => model.providerID === defaultModel()!.providerID && model.id === defaultModel()!.id)}><option value={JSON.stringify(defaultModel())}>{defaultModel()!.providerID} / {defaultModel()!.id} (currently saved; unavailable)</option></Show>
                <For each={availableModels()}>{(model) => <option value={JSON.stringify({ providerID: model.providerID, id: model.id })}>{model.providerName} / {model.name}</option>}</For>
              </select>
            </label>
            <p class="form-note">{runtimeStatus().status === "connected" ? `OpenCode's current default: ${openCodeDefaultModel() ? `${openCodeDefaultModel()!.providerID} / ${openCodeDefaultModel()!.id}` : "Not reported"}.` : "Connect OpenCode to browse available models. Until then, new tasks use OpenCode's own default."}</p>
            <Show when={modelError()}><p class="workspace-alert" role="alert">{modelError()}</p></Show>
            <button class="button button-primary" disabled={runtimeStatus().status !== "connected" || modelBusy() || (modelSelection() === (defaultModel() ? JSON.stringify(defaultModel()) : ""))} onClick={() => void saveDefaultModel()}>{modelBusy() ? "Saving…" : "Save model preference"}</button>
          </section>
        </section>
        <section class="health-panel"><div class="section-heading"><div><p class="eyebrow">SYSTEM OVERVIEW</p><h2>System health</h2><p>Foreman, its local database and OpenCode are monitored independently.</p></div><button class="button button-quiet" onClick={() => void refreshOperationalStatus()}>Refresh</button></div><div class="health-grid"><article class="health-card"><span class={`health-indicator ${healthInfo()?.server?.status === "ready" ? "health-good" : "health-bad"}`}/><div><strong>Foreman server</strong><span>{healthInfo()?.server?.status === "ready" ? "Running" : "Unavailable"}</span><small>{healthInfo()?.server ? `Node ${healthInfo()!.server!.nodeVersion} · uptime ${healthInfo()!.server!.uptimeSeconds}s` : "Status unavailable"}</small></div></article><article class="health-card"><span class={`health-indicator ${healthInfo()?.database?.status === "ready" ? "health-good" : "health-bad"}`}/><div><strong>Local database</strong><span>{healthInfo()?.database?.status === "ready" ? "Healthy" : "Degraded"}</span><small>{healthInfo()?.database ? `Schema v${healthInfo()!.database!.schemaVersion}` : "Status unavailable"}{healthInfo()?.database?.message ? ` · ${healthInfo()!.database!.message}` : ""}</small></div></article><article class="health-card"><span class={`health-indicator ${runtimeStatus().status === "connected" ? "health-good" : runtimeStatus().status === "stale" ? "health-warn" : "health-muted"}`}/><div><strong>OpenCode</strong><span>{runtimeStatus().status === "connected" ? `Connected · ${runtimeStatus().version ?? "2.4.x"}` : runtimeStatus().status === "stale" ? "Connection issue" : "Not connected"}</span><small>{runtimeStatus().mode ? `${runtimeStatus().mode} mode` : "Connect to enable task execution"}</small></div></article></div></section>
        <details class="backup-disclosure">
          <summary><span><strong>Backup & restore</strong><small>Export or restore your Foreman data · Advanced / occasional use</small></span><span class="backup-summary-action">Manage <span aria-hidden="true">⌄</span></span></summary>
          <section class="backup-panel"><div class="section-heading"><div><p class="eyebrow">DATA SAFETY</p><h2>Protect your workspace</h2><p>Save a portable copy of tasks, projects, activity and complete execution history.</p></div><button class="button button-primary" disabled={backupBusy() || healthInfo()?.database?.status !== "ready"} onClick={() => void downloadBackup()}>{backupBusy() ? "Preparing…" : "Download backup"}</button></div><div class="backup-policy"><span>Included: tasks, projects, activity, execution history, conversations, tool details and model preference</span><span>Excluded: OpenCode credentials, connection settings and redacted secrets</span></div><label class="backup-upload">Restore from backup<input type="file" accept=".fbackup,application/vnd.foreman.backup" disabled={backupBusy()} onChange={previewBackupRestore}/><small>Choose a .fbackup file to validate it and preview its contents. Nothing changes until you confirm the restore.</small></label><Show when={restorePreview()}><div class="restore-preview"><div><strong>Backup verified</strong><span>Created {new Date(restorePreview()!.manifest.createdAt).toLocaleString()} · schema v{restorePreview()!.manifest.schemaVersion}</span></div><div class="restore-counts"><span>{restorePreview()!.counts.tasks} tasks</span><span>{restorePreview()!.counts.projects} projects</span><span>{restorePreview()!.counts.activities} activity records</span><span>{restorePreview()!.counts.executionEvents ?? 0} execution events</span><span>{restorePreview()!.counts.conversationMessages ?? 0} conversation messages</span></div><p>Restore replaces current Foreman data. Disconnect OpenCode and ensure no task is running before confirming. A rollback copy of the current database will be retained.</p><div class="detail-actions"><button class="button button-danger" disabled={backupBusy() || runtimeStatus().status === "connected" || runtimeStatus().status === "stale"} onClick={() => void confirmBackupRestore()}>Confirm restore</button><button class="button button-quiet" disabled={backupBusy()} onClick={() => setRestorePreview(undefined)}>Cancel</button></div></div></Show></section>
        </details>
        <Show when={backupNotice()}><p class="backup-success" role="status">{backupNotice()}</p></Show>
      </div>
    </Show>    <Show when={selected() && !editing()}><div class="task-view" onClick={closeTaskOptionsOnOutsideClick} onTouchStart={handleTaskViewTouchStart} onTouchEnd={handleTaskViewTouchEnd} onTouchCancel={() => { pullRefreshStartY = undefined }}><section class="task-detail" role="region" aria-label="Task details"><div class="task-title-row"><div class="task-title-copy"><h2 id="detail-title">{selected()!.title}</h2></div><details class="task-options"><summary aria-label="Task options" title="Task options">...</summary><div class="task-options-menu"><button type="button" onClick={openEdit}>Edit task</button><button type="button" class="task-option-danger" disabled={!!selected()!.sessionID || !!selected()!.startPending} onClick={() => void deleteSelected()}>Delete task</button><button type="button" onClick={() => setSelected(undefined)}>Close task details</button><div class="task-options-divider"/><details class="task-options-section"><summary>Task information</summary><div class="task-metadata-content"><div class="detail-field"><span>Description</span><strong>{selected()!.description || "No description provided."}</strong></div><div class="detail-field"><span>Status</span><select aria-label="Task status" disabled={selected()!.column === "doing"} value={selected()!.column} onChange={(event) => void moveTask(selected()!, event.currentTarget.value as TaskColumn)}><option value="todo">Todo</option><option value="ready">Ready</option><option value="doing" disabled>Doing - runtime controlled</option><option value="done">Done</option></select></div><div class="detail-field"><span>Project directory</span><code>{selected()!.projectDirectory}</code></div><div class="detail-field"><span>Agent</span><strong>{selected()!.agent || "build"}</strong></div><div class="detail-field"><span>Model</span><strong>{selected()!.model ? selected()!.model!.providerID + " / " + selected()!.model!.id : "Not specified"}</strong></div><div class="detail-field"><span>OpenCode session</span><strong>{selected()!.sessionID || "Not started"}<Show when={selected()!.sessionID && runtimeStatus().sessionBaseUrl}><a class="session-open-link" href={runtimeStatus().sessionBaseUrl + "/" + encodeURIComponent(selected()!.sessionID!)} target="_blank" rel="noreferrer">Open in OpenCode</a></Show></strong></div><div class="detail-field"><span>Execution state</span><strong>{executionLabel(selected()!, runtimeStatus())}</strong></div><div class="detail-field"><span>Created</span><strong>{formatDate(selected()!.createdAt)}</strong></div></div></details><details class="task-options-section"><summary>Task activity <span class="task-activity-count">{activities().filter((item) => item.taskId === selected()!.id).length}</span></summary><div class="task-options-activity"><For each={activities().filter((item) => item.taskId === selected()!.id)}>{(item) => <p class="detail-activity">{item.summary} <time>{formatDate(item.occurredAt)}</time></p>}</For></div></details></div></details></div><Show when={taskActionError()}><div class="workspace-alert" role="alert"><span>{taskActionError()}</span><button class="text-button" type="button" onClick={() => setTaskActionError("")}>Dismiss</button></div></Show><Show when={selected()!.startPending}><p class="workspace-alert" role="status">Start outcome is unknown. Inspect OpenCode before retrying; Foreman has blocked duplicate session creation.</p><button class="button button-quiet" disabled={runtimeBusy()} onClick={() => void recoverStartClaim()}>I confirmed no session exists · clear start lock</button></Show><Show when={selected()!.lastError}><p class="workspace-alert" role="status">{selected()!.lastError}</p></Show><Show when={selected()!.sessionID && selected()!.initialPromptState === "pending"}><p class="form-note">The initial prompt delivery state is unknown. Inspect this session in OpenCode before taking another action.</p></Show><Show when={selected()!.sessionID}><section class="task-conversation" aria-label="OpenCode conversation"><div class="conversation-heading"><h3>Conversation</h3><span>OpenCode {runtimeStatus().version ?? "version unavailable"} · {conversationMessages().length} messages · {conversationPersistenceLabel()}</span><button class="text-button jump-latest-button" type="button" onClick={() => jumpToLatestMessage()}>↓ Latest message</button></div><Show when={conversationError()}><div class="workspace-alert" role="alert"><span>{conversationError()}</span><button class="icon-button" aria-label="Dismiss conversation error" onClick={() => setConversationError("")}>�</button></div></Show><Show when={liveProgress()}><div class={`live-progress ${liveProgressActive() ? "live-progress-active" : "live-progress-idle"}`} role="status" aria-live="polite"><Show when={liveProgressActive()}><span class="live-progress-dot"/></Show><Show when={!liveProgressActive()}><span class="live-progress-check">✓</span></Show><span>{liveProgress()}</span></div></Show><div ref={conversationScrollElement} class="conversation-scroll" onScroll={(event) => { const element = event.currentTarget; conversationAutoFollow = element.scrollHeight - element.scrollTop - element.clientHeight <= 80 }} onPointerDown={(event) => { if (event.target instanceof Element && event.target.closest("summary")) conversationAutoFollow = false }} onClick={(event) => { if (event.target instanceof Element && event.target.closest("summary")) conversationAutoFollow = false }}><Show when={conversationMessages().length === 0}><p class="form-note">No conversation messages are available yet.</p></Show><Index each={conversationMessages()}>{(message) => <article class={`conversation-message conversation-${message().role}`}><header><span class="conversation-avatar">{message().role === "assistant" ? "O" : "Y"}</span><strong>{message().role === "assistant" ? "OpenCode" : "You"}</strong><Show when={message().role === "assistant"}><small class="conversation-model">{message().model?.providerID ?? ""} / {message().model?.id ?? ""}</small></Show><time>{formatDate(message().createdAt)}</time></header><MessageParts message={message()}/></article>}</Index></div></section></Show><Show when={!selected()!.sessionID}><div class="detail-actions"><button class="button button-primary" disabled={runtimeStatus().status !== "connected" || selected()!.column !== "ready" || selected()!.startPending || runtimeBusy()} onClick={() => void startSelected()}>{runtimeBusy() ? "Starting…" : selected()!.startPending ? "Start outcome unknown" : "Start task"}</button><Show when={runtimeStatus().status !== "connected"}><button class="button button-quiet" onClick={() => props.onNavigate("/settings")}>Connect OpenCode</button></Show></div></Show><Show when={selected()!.sessionID && selected()!.initialPromptState === "failed"}><button class="button button-primary" disabled={runtimeBusy() || runtimeStatus().status !== "connected"} onClick={() => void resendPrompt()}>Resend initial prompt</button></Show><Show when={selected()!.sessionID}><form class="follow-up-form" onSubmit={sendFollowUp}><div class="follow-up-composer"><textarea aria-label="Follow up in this session" required rows="1" maxlength="20000" disabled={runtimeBusy() || runtimeStatus().status !== "connected"} value={followUpText()} onInput={(event) => setFollowUpText(event.currentTarget.value)} onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey && !event.isComposing) { event.preventDefault(); if (followUpText().trim() && !runtimeBusy() && runtimeStatus().status === "connected") event.currentTarget.form?.requestSubmit() } }} placeholder="Message OpenCode... (Enter to send, Shift+Enter for newline)"/><div class="follow-up-toolbar"><label class="follow-up-model-picker"><span>Model</span><select aria-label="Follow-up model" value={followUpModel()} disabled={runtimeBusy() || runtimeStatus().status !== "connected"} onChange={(event) => setFollowUpModel(event.currentTarget.value)}><option value="">Current session model</option><For each={availableModels()}>{(model) => <option value={JSON.stringify({ providerID: model.providerID, id: model.id })}>{model.providerName} / {model.name}</option>}</For></select></label><span class="composer-hint">Shift+Enter for newline</span><button class="follow-up-send" type="submit" aria-label="Send message" title="Send message" disabled={!followUpText().trim() || runtimeBusy() || runtimeStatus().status !== "connected"}>{runtimeBusy() ? <span class="button-spinner"/> : "?"}</button></div></div></form></Show></section></div></Show>

    <Show when={showCreate() || editing()}><div class="detail-backdrop" role="presentation" onClick={() => { setShowCreate(false); setEditing(false) }}><section class="task-form-dialog" role="dialog" aria-modal="true" aria-labelledby="task-form-title" onClick={(event) => event.stopPropagation()}><div class="detail-head"><div><span class="eyebrow">WORK ITEM</span><h2 id="task-form-title">{editing() ? "Edit task" : "Create task"}</h2></div><button class="icon-button" aria-label="Close task form" onClick={() => { setShowCreate(false); setEditing(false) }}>×</button></div><Show when={taskFormError()}><p class="workspace-alert" role="alert">{taskFormError()}</p></Show><form onSubmit={saveTask}><label>Task title<input required maxlength="200" autofocus value={formTitle()} onInput={(event) => setFormTitle(event.currentTarget.value)} placeholder="What needs to be done?"/></label><label>Description<textarea rows="4" value={formDescription()} onInput={(event) => setFormDescription(event.currentTarget.value)} placeholder="Describe the intent and expected outcome…"/></label><label>Project folder<input required value={formProject()} onInput={(event) => setFormProject(event.currentTarget.value)} list="project-directories" placeholder="C:\\work\\project"/><datalist id="project-directories"><For each={projects()}>{(project) => <option value={project.directory}>{project.name}</option>}</For></datalist></label><label>Project name<input value={formProjectName()} onInput={(event) => setFormProjectName(event.currentTarget.value)} placeholder="Optional display name"/></label><label>Agent<input value={formAgent()} onInput={(event) => setFormAgent(event.currentTarget.value)} placeholder="build"/></label><label>Model override (optional)<select aria-label="Task model override" value={formProvider() && formModel() ? JSON.stringify({ providerID: formProvider(), id: formModel() }) : ""} onChange={(event) => { if (!event.currentTarget.value) { setFormProvider(""); setFormModel(""); return }; const selectedModel = JSON.parse(event.currentTarget.value) as ModelReference; setFormProvider(selectedModel.providerID); setFormModel(selectedModel.id) }}><option value="">Use Foreman default / OpenCode default</option><Show when={formProvider() && formModel() && !availableModels().some((model) => model.providerID === formProvider() && model.id === formModel())}><option value={JSON.stringify({ providerID: formProvider(), id: formModel() })}>{formProvider()} / {formModel()} (saved override)</option></Show><For each={availableModels()}>{(model) => <option value={JSON.stringify({ providerID: model.providerID, id: model.id })}>{model.providerName} / {model.name}</option>}</For></select></label><p class="form-note">A task override wins over the Foreman default. Moving a task to Ready does not start an OpenCode session.</p><div class="detail-actions"><button class="button button-primary" type="submit" disabled={saving()}>{saving() ? "Saving…" : editing() ? "Save changes" : "Create task"}</button><button class="button button-quiet" type="button" onClick={() => { setShowCreate(false); setEditing(false) }}>Cancel</button></div></form></section></div></Show>
  </>
}
