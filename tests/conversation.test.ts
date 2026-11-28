import { describe, expect, it } from "vitest"
import { groupAssistantTurns, isLiveAssistantMessagePersisted, mergeLiveAssistantMessage } from "../src/domain/conversation"

describe("conversation turn grouping", () => {
  it("combines consecutive OpenCode assistant tool messages into one assistant turn", () => {
    const messages = groupAssistantTurns([
      { id: "user-1", role: "user", text: "Investigate the workflow", createdAt: 1 },
      { id: "assistant-tool-1", role: "assistant", text: "I will inspect the files first.", finish: "tool-calls", createdAt: 2, parts: [{ type: "tool", id: "read-1", name: "read", status: "completed", startedAt: 2 }] },
      { id: "assistant-tool-2", role: "assistant", text: "Now I will search the code.", finish: "tool-calls", createdAt: 3, parts: [{ type: "tool", id: "grep-1", name: "grep", status: "completed", startedAt: 3 }] },
      { id: "assistant-final", role: "assistant", text: "Here is the workflow.", finish: "stop", createdAt: 4, model: { providerID: "openai", id: "gpt" }, parts: [{ type: "text", text: "Here is the workflow." }] },
      { id: "user-2", role: "user", text: "Draw it", createdAt: 5 },
    ])

    expect(messages).toHaveLength(3)
    expect(messages[1]).toMatchObject({
      id: "assistant-tool-1",
      role: "assistant",
      text: "Here is the workflow.",
      finish: "stop",
      messageIds: ["assistant-tool-1", "assistant-tool-2", "assistant-final"],
      parts: [{ type: "tool", id: "read-1" }, { type: "tool", id: "grep-1" }],
      model: { providerID: "openai", id: "gpt" },
    })
    expect(messages[2]).toMatchObject({ id: "user-2", role: "user" })
  })

  it("keeps separate assistant turns apart when a user message intervenes", () => {
    const messages = groupAssistantTurns([
      { id: "assistant-1", role: "assistant", text: "First answer", createdAt: 1 },
      { id: "user-1", role: "user", text: "Follow up", createdAt: 2 },
      { id: "assistant-2", role: "assistant", text: "Second answer", createdAt: 3 },
    ])
    expect(messages.map((message) => message.id)).toEqual(["assistant-1", "user-1", "assistant-2"])
  })

  it("keeps a tool-using assistant turn unfinished until the final response arrives", () => {
    const messages = groupAssistantTurns([
      { id: "assistant-tool-1", role: "assistant", text: "Inspecting files", finish: "tool-calls", createdAt: 1, parts: [{ type: "tool", id: "read-1", name: "read", status: "completed", startedAt: 1 }] },
      { id: "assistant-tool-2", role: "assistant", text: "Running tests", finish: "tool-calls", createdAt: 2, parts: [{ type: "tool", id: "bash-1", name: "bash", status: "completed", startedAt: 2 }] },
    ])

    expect(messages).toHaveLength(1)
    expect(messages[0]).toMatchObject({ finish: "tool-calls", parts: [{ id: "read-1" }, { id: "bash-1" }] })
  })

  it("keeps the complete streamed response visible when OpenCode has persisted only a partial message", () => {
    const live = { id: "assistant-final", text: "First paragraph.\n\nSecond paragraph.\n\nThird paragraph.", createdAt: 3 }
    const partial = [
      { id: "user-1", role: "user" as const, text: "Do the work", createdAt: 1 },
      { id: "assistant-context", role: "assistant" as const, text: "Preceding assistant note", createdAt: 2 },
      { id: "assistant-final", role: "assistant" as const, text: "First paragraph.", createdAt: 3 },
    ]

    expect(isLiveAssistantMessagePersisted(partial, live)).toBe(false)
    expect(mergeLiveAssistantMessage(groupAssistantTurns(partial), live)[1].text)
      .toBe(`Preceding assistant note\n\n${live.text}`)
  })

  it("retires streamed text only after the persisted message contains the complete response", () => {
    const live = { id: "assistant-final", text: "First paragraph.\n\nSecond paragraph.", createdAt: 3 }
    const persisted = [
      { id: "assistant-final", role: "assistant" as const, text: "First paragraph.\n\nSecond paragraph.", createdAt: 2 },
    ]

    expect(isLiveAssistantMessagePersisted(persisted, live)).toBe(true)
    expect(mergeLiveAssistantMessage(groupAssistantTurns(persisted), undefined)[0].text).toBe(live.text)
  })
})
