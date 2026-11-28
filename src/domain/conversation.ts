export type ConversationPart =
  | { type: "text"; text: string }
  | { type: "tool"; id: string; name: string; status: "running" | "completed" | "error" | "streaming"; input?: Record<string, unknown>; output?: string; error?: string; metadata?: Record<string, unknown>; truncated?: boolean; startedAt: number; finishedAt?: number }

export type ConversationMessage = {
  id: string
  role: "user" | "assistant"
  text: string
  createdAt: number
  finish?: "stop" | "length" | "tool-calls" | "content-filter" | "error" | "unknown"
  model?: { providerID: string; id: string }
  parts?: ConversationPart[]
  /** Source OpenCode message IDs represented by this single UI turn. */
  messageIds?: string[]
  /** Original assistant message text, retained so live deltas can replace one source without losing the rest of the turn. */
  messageTexts?: Array<{ id: string; text: string }>
  truncated?: boolean
}

/** OpenCode may emit several assistant messages while one turn is using tools.
 * Present consecutive assistant messages as one conversational response. */
export function groupAssistantTurns(messages: ConversationMessage[]): ConversationMessage[] {
  const result: ConversationMessage[] = []
  for (const message of messages) {
    if (message.role === "user") {
      result.push(message)
      continue
    }
    const previous = result.at(-1)
    if (previous?.role === "assistant") {
      const text = message.finish === "tool-calls" ? "" : message.text.trim()
      previous.messageTexts = [...(previous.messageTexts ?? [{ id: previous.id, text: previous.text }]), { id: message.id, text }]
      previous.text = previous.messageTexts.map((part) => part.text.trim()).filter(Boolean).join("\n\n")
      previous.parts = [...(previous.parts ?? []), ...(message.parts ?? []).filter((part) => part.type === "tool")]
      previous.messageIds = [...(previous.messageIds ?? [previous.id]), message.id]
      previous.model = message.model ?? previous.model
      // The latest source message determines whether OpenCode is still
      // working through tools or has delivered the final assistant response.
      previous.finish = message.finish ?? previous.finish
      continue
    }
    result.push({
      ...message,
      text: message.finish === "tool-calls" ? "" : message.text,
      parts: (message.parts ?? []).filter((part) => part.type === "tool"),
      messageIds: [message.id],
      messageTexts: [{ id: message.id, text: message.finish === "tool-calls" ? "" : message.text }],
    })
  }
  return result
}

export type LiveAssistantMessage = { id: string; text: string; createdAt: number }

/** Keep streamed text visible until the persisted OpenCode transcript catches up. */
export function mergeLiveAssistantMessage(
  messages: ConversationMessage[],
  live: LiveAssistantMessage | undefined,
): ConversationMessage[] {
  if (!live?.text) return messages
  const result = [...messages]
  const last = result.at(-1)
  if (last?.role === "assistant") {
    const sourceTexts = [...(last.messageTexts ?? [{ id: last.id, text: last.text }])]
    const existing = sourceTexts.find((part) => part.id === live.id)
    if (existing) {
      if (!existing.text.startsWith(live.text)) existing.text = live.text
    } else {
      sourceTexts.push({ id: live.id, text: live.text })
      last.messageIds = [...(last.messageIds ?? [last.id]), live.id]
    }
    last.messageTexts = sourceTexts
    last.text = sourceTexts.map((part) => part.text.trim()).filter(Boolean).join("\n\n")
    return result
  }
  return [...result, { id: live.id, role: "assistant", text: live.text, createdAt: live.createdAt, parts: [], messageIds: [live.id] }]
}

export function isLiveAssistantMessagePersisted(messages: ConversationMessage[], live: LiveAssistantMessage | undefined): boolean {
  if (!live?.text.trim()) return false
  const persisted = messages.find((message) => message.role === "assistant" && message.id === live.id)
  return !!persisted?.text.trim() && persisted.text.includes(live.text.trim())
}
