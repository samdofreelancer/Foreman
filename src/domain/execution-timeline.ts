export type ExecutionActivity = {
  id: string
  name: string
  detail?: string
  status: "running" | "succeeded" | "failed"
  startedAt: number
  finishedAt?: number
}

export function toolActivityFromEvent(
  type: string,
  properties: Record<string, unknown>,
  activities: ExecutionActivity[],
  now = Date.now(),
): ExecutionActivity[] {
  const id = typeof properties.id === "string" ? properties.id : undefined
  if (!id) return activities
  if (type === "session.tool.input.started") {
    const name = typeof properties.name === "string" ? properties.name.slice(0, 100) : "tool"
    const detail = typeof properties.detail === "string" ? properties.detail.slice(0, 240) : undefined
    const next = activities.filter((item) => item.id !== id)
    return [...next, { id, name, ...(detail ? { detail } : {}), status: "running" as const, startedAt: now }].slice(-100)
  }
  if (type === "session.tool.success" || type === "session.tool.failed") {
    return activities.map((item) => item.id === id
      ? { ...item, status: type === "session.tool.success" ? "succeeded" : "failed", finishedAt: now }
      : item)
  }
  return activities
}

export function toolActivityLabel(name: string): string {
  const normalized = name.toLowerCase()
  if (normalized.includes("grep") || normalized.includes("search")) return "Search"
  if (normalized.includes("glob") || normalized.includes("find")) return "Find files"
  if (normalized.includes("read")) return "Read file"
  if (normalized.includes("edit") || normalized.includes("patch")) return "Edit file"
  if (normalized.includes("write")) return "Write file"
  if (normalized.includes("bash") || normalized.includes("shell") || normalized.includes("terminal")) return "Terminal"
  return name
}
