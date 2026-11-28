import { describe, expect, it } from "vitest"
import { toolActivityFromEvent, toolActivityLabel, type ExecutionActivity } from "../src/domain/execution-timeline"

describe("execution timeline", () => {
  it("tracks tool lifecycle and retains a safe detail summary", () => {
    const started = toolActivityFromEvent("session.tool.input.started", { id: "call-1", name: "grep", detail: "src/**/*.tsx" }, [], 100)
    expect(started).toEqual([{ id: "call-1", name: "grep", detail: "src/**/*.tsx", status: "running", startedAt: 100 }])
    expect(toolActivityFromEvent("session.tool.success", { id: "call-1" }, started, 145)[0]).toMatchObject({ status: "succeeded", finishedAt: 145 })
    expect(toolActivityFromEvent("session.tool.failed", { id: "call-1" }, started, 150)[0]).toMatchObject({ status: "failed", finishedAt: 150 })
  })

  it("ignores malformed events and bounds retained activity", () => {
    expect(toolActivityFromEvent("session.tool.success", {}, [], 1)).toEqual([])
    const events = Array.from({ length: 105 }, (_, index) => ({ id: `call-${index}`, name: "read" }))
    const result = events.reduce<ExecutionActivity[]>((items, event, index) => toolActivityFromEvent("session.tool.input.started", event, items, index), [])
    expect(result).toHaveLength(100)
    expect(result[0].id).toBe("call-5")
  })

  it("maps common OpenCode tools to readable activity labels", () => {
    expect(toolActivityLabel("grep")).toBe("Search")
    expect(toolActivityLabel("read")).toBe("Read file")
    expect(toolActivityLabel("bash")).toBe("Terminal")
  })
})
