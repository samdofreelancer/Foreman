#!/usr/bin/env node
import open from "open"
import { pathToFileURL } from "node:url"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { startForemanLoopback, type ForemanLoopbackServers, type ForemanServerOptions } from "./server"
import { initializeForeman } from "./bootstrap"
import { TaskExecutionService } from "../application/task-execution"
import { ForemanRuntimeController } from "./runtime-controller"

export type ForemanCliRuntime = Pick<ForemanLoopbackServers, "url"> & { databasePath: string; close(): Promise<void> }

export type ForemanCliOptions = {
  port?: number
  openBrowser?: boolean
  logger?: ForemanServerOptions["logger"]
  staticRoot?: string
  dataDirectory?: string
}

export function parseForemanPort(value: string | undefined): number {
  if (value === undefined || value === "") return 4317
  if (!/^\d+$/.test(value)) throw new Error("Foreman port must be an integer between 1 and 65535")
  const port = Number(value)
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new Error("Foreman port must be an integer between 1 and 65535")
  }
  return port
}

export async function startForemanCli(options: ForemanCliOptions = {}): Promise<ForemanCliRuntime> {
  const port = options.port ?? parseForemanPort(process.env.FOREMAN_PORT)
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
    throw new Error("Foreman port must be an integer between 1 and 65535 (or 0 for an ephemeral test port)")
  }

  const bootstrap = initializeForeman({ dataDirectory: options.dataDirectory })
  let runtimeController: ForemanRuntimeController | undefined
  const execution = bootstrap.tasks && bootstrap.activities
    ? new TaskExecutionService({
      tasks: bootstrap.tasks,
      activities: bootstrap.activities,
      transaction: bootstrap.transaction,
      gateway: () => runtimeController?.activeGateway,
      defaultModel: () => bootstrap.modelSettings?.getDefaultModel() ?? undefined,
    })
    : undefined
  if (bootstrap.tasks && execution) runtimeController = new ForemanRuntimeController(bootstrap.tasks, execution, { settings: bootstrap.runtimeSettings, modelSettings: bootstrap.modelSettings, executionEvents: bootstrap.executionEvents, conversations: bootstrap.conversations })
  await runtimeController?.restore()
  let runtime: ForemanLoopbackServers
  try {
    runtime = await startForemanLoopback({
      host: process.env.FOREMAN_HOST === "0.0.0.0" ? "0.0.0.0" : undefined,
      port,
      logger: options.logger,
      repositories: bootstrap.tasks && bootstrap.projects && bootstrap.activities
        ? { tasks: bootstrap.tasks, projects: bootstrap.projects, activities: bootstrap.activities, executionEvents: bootstrap.executionEvents, conversations: bootstrap.conversations, inboxReadState: bootstrap.inboxReadState, transaction: bootstrap.transaction }
        : undefined,
      execution,
      runtime: runtimeController,
      backup: bootstrap.backup,
      staticRoot: options.staticRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), "../../dist/client"),
      health: () => {
        const database = bootstrap.health()
        return {
          status: database.status === "ready" ? "ok" : "degraded",
          server: { status: "ready", uptimeSeconds: Math.floor(process.uptime()), nodeVersion: process.version },
          database,
          runtime: runtimeController?.status ?? { status: "disconnected" },
        }
      },
    })
  } catch (error) {
    bootstrap.close()
    throw error
  }
  const shouldOpenBrowser = options.openBrowser ?? process.env.FOREMAN_NO_OPEN !== "1"
  if (shouldOpenBrowser) {
    void open(runtime.url).catch(() => {
      process.stderr.write("Foreman started, but the browser could not be opened automatically.\n")
    })
  }
  return {
    url: runtime.url,
    databasePath: bootstrap.databasePath,
    close: async () => {
      try { await runtime.close() } finally { bootstrap.close() }
    },
  }
}

async function main(): Promise<void> {
  const runtime = await startForemanCli()
  process.stdout.write(`Foreman is running at ${runtime.url}\n`)

  let closing = false
  const shutdown = (): void => {
    if (closing) return
    closing = true
    void runtime.close().catch(() => {
      process.stderr.write("Foreman encountered an error during shutdown.\n")
      process.exitCode = 1
    })
  }
  process.once("SIGINT", shutdown)
  process.once("SIGTERM", shutdown)
}

const entrypoint = process.argv[1]
if (entrypoint && import.meta.url === pathToFileURL(resolve(entrypoint)).href) {
  void main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : "Unknown startup error"
    process.stderr.write(`Foreman failed to start: ${message}\n`)
    process.exitCode = 1
  })
}
