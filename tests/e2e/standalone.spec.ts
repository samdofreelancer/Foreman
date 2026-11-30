import { expect, test } from "@playwright/test"

test("launches independently and renders the Board without OpenCode", async ({ page }) => {
  await page.goto("/")
  await expect(page).toHaveURL(/\/board$/)
  await expect(page.getByRole("heading", { name: "Board", exact: true })).toBeVisible()
  await expect(page.getByText("OpenCode disconnected").first()).toBeVisible()
  await expect(page.getByText("Local app running")).toBeVisible()
  const health = await page.request.get("/api/health")
  expect(await health.json()).toMatchObject({ status: "ok", server: { status: "ready" }, database: { status: "ready", schemaVersion: 7 }, runtime: { status: "disconnected" } })
  await expect(page.getByText("Plan and track work by task, not by chat session.")).toBeVisible()
})

test("announces a safe database recovery state when local storage is unavailable", async ({ page }) => {
  await page.route("**/api/health", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ status: "degraded", database: { status: "degraded", schemaVersion: 0, message: "Foreman could not safely open its local database. The original data has not been deleted." } }),
  }))
  await page.goto("/board")
  await expect(page.getByRole("alert")).toContainText("original data has not been deleted")
  await expect(page.getByRole("button", { name: "Try again" })).toBeVisible()
})

test("supports direct route navigation and refresh", async ({ page, isMobile }) => {
  await page.goto("/projects")
  await expect(page.getByRole("heading", { name: "Projects", exact: true })).toBeVisible()
  await page.reload()
  await expect(page.getByRole("heading", { name: "Projects", exact: true })).toBeVisible()
  if (isMobile) await page.getByRole("navigation", { name: "Primary tabs" }).getByRole("link", { name: "Board" }).click()
  else await page.getByRole("navigation", { name: "Main navigation" }).getByRole("link", { name: "Board" }).click()
  await expect(page).toHaveURL(/\/board$/)
})

test("keeps page-operation errors scoped to the page where they occurred", async ({ page, isMobile }) => {
  await page.route("**/api/tasks", (route) => route.fulfill({
    status: 503,
    contentType: "application/json",
    body: JSON.stringify({ error: { message: "Task list is temporarily unavailable." } }),
  }))
  await page.goto("/board")
  await expect(page.getByRole("alert")).toContainText("Task list is temporarily unavailable.")

  if (isMobile) await page.getByRole("navigation", { name: "Primary tabs" }).getByRole("link", { name: "Projects" }).click()
  else await page.getByRole("navigation", { name: "Main navigation" }).getByRole("link", { name: "Projects" }).click()

  await expect(page.getByRole("heading", { name: "Projects", exact: true })).toBeVisible()
  await expect(page.getByRole("alert")).toHaveCount(0)
})

test("shows fixed bottom tabs on mobile and keeps the desktop sidebar", async ({ page, isMobile }) => {
  test.skip(!isMobile, "Narrow viewport interaction is covered by the mobile project")
  await page.goto("/board")
  const navigation = page.getByRole("navigation", { name: "Primary tabs" })
  await expect(navigation).toBeVisible()
  await expect(navigation.getByRole("link")).toHaveCount(5)
  await expect(page.getByRole("button", { name: "Open navigation" })).toHaveCount(0)
  await navigation.getByRole("link", { name: "Activity" }).click()
  await expect(page).toHaveURL(/\/activity$/)
  await expect(page.getByRole("heading", { name: "Activity", exact: true })).toBeVisible()
  await expect(navigation.getByRole("link", { name: "Activity" })).toHaveAttribute("aria-current", "page")
})

test("creates a fresh local browser session after a browser context restart", async ({ browser }) => {
  const firstContext = await browser.newContext()
  const firstPage = await firstContext.newPage()
  await firstPage.goto("/board")
  await expect(firstPage.getByRole("heading", { name: "Board", exact: true })).toBeVisible()
  await firstContext.close()

  const restartedContext = await browser.newContext()
  const restartedPage = await restartedContext.newPage()
  await restartedPage.goto("/board")
  await expect(restartedPage.getByRole("heading", { name: "Board", exact: true })).toBeVisible()
  await expect(restartedPage.getByText("Local app running")).toBeVisible()
  await restartedContext.close()
})

test("keeps the application within the viewport without horizontal page overflow", async ({ page }) => {
  await page.goto("/board")
  const dimensions = await page.evaluate(() => ({ viewport: document.documentElement.clientWidth, content: document.documentElement.scrollWidth }))
  expect(dimensions.content).toBeLessThanOrEqual(dimensions.viewport)
})

test("scrolls long Projects content inside the page pane instead of the document", async ({ page }) => {
  await page.goto("/projects")
  await expect(page.getByRole("heading", { name: "Projects", exact: true })).toBeVisible()
  const pagePane = page.locator(".page-content")
  await page.locator(".projects-overview").evaluate((element) => { (element as HTMLElement).style.minHeight = "1800px" })

  await expect.poll(() => pagePane.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true)
  const before = await page.evaluate(() => ({ documentHeight: document.documentElement.scrollHeight, viewportHeight: document.documentElement.clientHeight, windowY: window.scrollY }))
  expect(before.documentHeight).toBeLessThanOrEqual(before.viewportHeight)
  expect(before.windowY).toBe(0)

  await pagePane.evaluate((element) => { element.scrollTop = element.scrollHeight })
  await expect.poll(() => pagePane.evaluate((element) => element.scrollTop > 0)).toBe(true)
  expect(await page.evaluate(() => window.scrollY)).toBe(0)
})

test("manages tasks on the Board and persists changes across reload", async ({ page }) => {
  const taskTitle = `Implement task board ${Date.now()}`
  await page.goto("/board")
  await page.getByRole("button", { name: "New task" }).click()
  await page.getByLabel("Task title").fill(taskTitle)
  await page.getByLabel("Description").fill("Connect Solid UI to SQLite")
  await page.getByLabel("Project folder").fill("C:\\work\\foreman-e2e")
  await page.getByLabel("Project name").fill("Foreman E2E")
  await page.getByRole("button", { name: "Create task" }).click()

  const card = page.getByRole("button", { name: new RegExp(`Foreman E2E ${taskTitle}`) })
  await expect(card).toBeVisible()
  await card.focus()
  await page.keyboard.press("Enter")
  await expect(page.getByRole("region", { name: "Task details" })).toContainText("Connect Solid UI to SQLite")
  await expect(page.getByRole("region", { name: "Task details" })).toContainText("Not started")
  await page.locator(".task-options").getByLabel("Task options").click()
  await page.locator(".task-options").getByRole("button", { name: "Edit task" }).click()
  await page.getByLabel("Task title").fill(`${taskTitle} revised`)
  await page.getByRole("button", { name: "Save changes" }).click()
  await expect(page.getByRole("button", { name: new RegExp(`Foreman E2E ${taskTitle} revised`) })).toBeVisible()
  await page.locator(".task-options").getByLabel("Task options").click()
  await page.locator(".task-options").getByRole("button", { name: "Close task details" }).click()

  await page.getByRole("combobox", { name: `Move ${taskTitle} revised` }).selectOption("ready")
  await expect(page.getByRole("region", { name: "Task board" }).getByRole("region", { name: "Ready column" })).toContainText(`${taskTitle} revised`)
  await page.reload()
  await expect(page.getByRole("region", { name: "Ready column" })).toContainText(`${taskTitle} revised`)

  await page.getByLabel("Search tasks").fill("does not exist")
  await expect(page.getByRole("heading", { name: "No matching tasks" })).toBeVisible()
  await page.getByRole("button", { name: "Clear filters" }).click()
  await expect(page.getByRole("region", { name: "Ready column" })).toContainText(`${taskTitle} revised`)
  await page.getByRole("button", { name: new RegExp(`Foreman E2E ${taskTitle} revised`) }).click()
  page.once("dialog", (dialog) => dialog.accept())
  await page.locator(".task-options").getByLabel("Task options").click()
  await page.locator(".task-options").getByRole("button", { name: "Delete task" }).click()
  await expect(page.getByRole("button", { name: new RegExp(`Foreman E2E ${taskTitle} revised`) })).toHaveCount(0)
})

test("adds projects manually and shows task activity", async ({ page, isMobile }) => {
  const projectName = `Local tools ${Date.now()}`
  await page.goto("/projects")
  await page.getByText("＋ Add manually").click()
  await page.getByLabel("Project name").fill(projectName)
  await page.getByLabel("Absolute folder path").fill(`C:\\work\\${projectName.replaceAll(" ", "-")}`)
  await page.getByRole("button", { name: "Add project", exact: true }).click()
  await expect(page.getByText(projectName, { exact: true })).toBeVisible()
  if (isMobile) await page.getByRole("navigation", { name: "Primary tabs" }).getByRole("link", { name: "Activity" }).click()
  else await page.getByRole("navigation", { name: "Main navigation" }).getByRole("link", { name: "Activity" }).click()
  await expect(page.getByRole("heading", { name: "Activity", exact: true })).toBeVisible()
  await expect(page.getByText(`Added project: ${projectName}`)).toBeVisible()
})

test("opens the native Windows folder picker and fills the selected project directory", async ({ page }) => {
  await page.route("**/api/filesystem/pick-folder**", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ path: "C:\\work\\foreman" }) }))
  await page.goto("/projects")
  await page.getByText("＋ Add manually").click()
  await expect(page.getByText("Opens the Windows folder selection dialog on the PC running Foreman.")).toBeVisible()
  await page.getByRole("button", { name: "Browse…" }).click()
  await expect(page.getByLabel("Absolute folder path")).toHaveValue("C:\\work\\foreman")
  await expect(page.getByLabel("Project name")).toHaveValue("foreman")
})

test("filters tasks across projects and supports keyboard task opening", async ({ page }) => {
  const suffix = Date.now()
  const firstTitle = `Alpha task ${suffix}`
  const secondTitle = `Beta task ${suffix}`
  await page.goto("/board")
  const createTask = async (title: string, directory: string) => {
    await page.getByRole("button", { name: "New task" }).click()
    await page.getByLabel("Task title").fill(title)
    await page.getByLabel("Project folder").fill(directory)
    await page.getByRole("button", { name: "Create task" }).click()
    await expect(page.getByRole("button", { name: new RegExp(title) })).toBeVisible()
  }
  const alphaDirectory = `C:\\work\\alpha-${suffix}`
  const betaDirectory = `C:\\work\\beta-${suffix}`
  await createTask(firstTitle, alphaDirectory)
  await createTask(secondTitle, betaDirectory)
  await page.getByLabel("Filter by project").selectOption(alphaDirectory)
  const alphaCard = page.getByRole("button", { name: new RegExp(firstTitle) })
  await expect(alphaCard).toBeVisible()
  await expect(page.getByRole("button", { name: new RegExp(secondTitle) })).toHaveCount(0)
  await alphaCard.focus()
  await page.keyboard.press("Enter")
  await expect(page.getByRole("region", { name: "Task details" })).toContainText(firstTitle)
})

test("opens task details as a full-workspace chat and sends follow-up to its linked session", async ({ page, isMobile }) => {
  let startedTaskId = ""
  let followUpPayload: { text?: string; model?: { providerID: string; id: string } } | undefined
  let releaseFollowUp!: () => void
  let failFollowUp = false
  await page.route("**/api/runtime", (route) => route.fulfill({
    status: 200, contentType: "application/json", body: JSON.stringify({ runtime: { status: "connected", mode: "managed", version: "2.4.2", sessionBaseUrl: "http://127.0.0.1:4096/server/aHR0cDovLzEyNy4wLjAuMTo0MDk2/session" } }),
  }))
  await page.route("**/api/runtime/models", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ models: [{ providerID: "anthropic", providerName: "Anthropic", id: "claude-sonnet", name: "Claude Sonnet" }, { providerID: "openai", providerName: "OpenAI", id: "gpt-6-codex", name: "GPT-6 Codex" }] }) }))
  await page.route("**/api/tasks", async (route) => {
    if (route.request().method() !== "GET") return route.continue()
    const response = await route.fetch()
    const payload = await response.json() as { tasks: Array<Record<string, unknown>> }
    payload.tasks = payload.tasks.map((task) => task.id === startedTaskId
      ? { ...task, column: "doing", sessionID: "ses-e2e", initialPromptState: "sent", startedAt: Date.now() }
      : task)
    await route.fulfill({ response, json: payload })
  })
  await page.route("**/api/tasks/*", async (route) => {
    if (route.request().method() !== "GET") return route.continue()
    const response = await route.fetch()
    const payload = await response.json() as { task: Record<string, unknown>; activity: unknown[]; messages?: unknown[]; executionEvents?: unknown[]; persistence?: unknown }
    if (payload.task.id === startedTaskId) {
      payload.task = { ...payload.task, column: "doing", sessionID: "ses-e2e", initialPromptState: "sent", startedAt: Date.now() }
      payload.persistence = { status: "persisted", lastCommittedSequence: 1, updatedAt: Date.now() }
      payload.messages = [
        { id: "msg-user-e2e", role: "user", text: "Tìm hiểu về agentic", createdAt: Date.now() - 5000 },
        { id: "msg-assistant-agentic", role: "assistant", finish: "stop", model: { providerID: "anthropic", id: "claude-sonnet-4-5" }, text: "Agentic systems combine reasoning, planning and tool use.", parts: [{ type: "text", text: "Agentic systems combine reasoning, planning and tool use." }], createdAt: Date.now() - 4500 },
        { id: "msg-user-sse", role: "user", text: "research về SSE", createdAt: Date.now() - 4000 },
        { id: "msg-assistant-tool-read", role: "assistant", finish: "tool-calls", model: { providerID: "anthropic", id: "claude-sonnet-4-5" }, text: "Inspecting the source tree…", parts: [
          { type: "tool", id: "tool-read-1", name: "read", status: "completed", input: { filePath: "src/server.ts" }, output: "export async function startServer() {\\n  return app.listen()\\n}", startedAt: Date.now() - 1800, finishedAt: Date.now() - 1200 },
        ], createdAt: Date.now() - 1500 },
        { id: "msg-assistant-tool-bash", role: "assistant", finish: "tool-calls", model: { providerID: "anthropic", id: "claude-sonnet-4-5" }, text: "Running the tests…", parts: [
          { type: "tool", id: "tool-bash-1", name: "bash", status: "completed", input: { command: "npm test" }, output: "42 tests passed", startedAt: Date.now() - 1100, finishedAt: Date.now() - 500 },
        ], createdAt: Date.now() - 400 },
        { id: "msg-assistant-final", role: "assistant", finish: "stop", model: { providerID: "anthropic", id: "claude-sonnet-4-5" }, text: "## Migration verification\n\n**All 22 tests pass.** Rollback behavior is covered.\n\n### Remaining gaps\n\n- Corrupt database startup\n- Restore rollback after activation failure\n\n```bash\nnpm test\n```", parts: [
          { type: "text", text: "## Migration verification\n\n**All 22 tests pass.** Rollback behavior is covered.\n\n### Remaining gaps\n\n- Corrupt database startup\n- Restore rollback after activation failure\n\n```bash\nnpm test\n```" },
        ], createdAt: Date.now() },
        ...(followUpPayload?.text ? [
          { id: "msg-follow-up-e2e", role: "user", text: followUpPayload.text, createdAt: Date.now() },
          { id: "msg-follow-up-tool-e2e", role: "assistant", finish: "tool-calls", model: { providerID: "anthropic", id: "claude-sonnet-4-5" }, text: "", parts: [
            { type: "tool", id: "tool-follow-up-e2e", name: "bash", status: "running", input: { command: "npm test" }, output: "Running follow-up tool output.\\n".repeat(80), startedAt: Date.now() },
          ], createdAt: Date.now() + 1 },
        ] : []),
      ]
      payload.executionEvents = [
        { id: "event-started", taskId: startedTaskId, sessionId: "ses-e2e", type: "session.execution.started", occurredAt: Date.now() - 3000 },
        { id: "event-tool-start", taskId: startedTaskId, sessionId: "ses-e2e", assistantMessageId: "msg-live-e2e", toolCallId: "tool-read-1", type: "session.tool.input.started", toolName: "read", detail: "filePath: src/server.ts", occurredAt: Date.now() - 2000 },
        { id: "event-tool-success", taskId: startedTaskId, sessionId: "ses-e2e", assistantMessageId: "msg-live-e2e", toolCallId: "tool-read-1", type: "session.tool.success", toolName: "read", detail: "filePath: src/server.ts", occurredAt: Date.now() - 1000 },
      ]
    }
    await route.fulfill({ response, json: payload })
  })
  await page.route("**/api/tasks/*/events", (route) => route.fulfill({ status: 200, headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" }, body: ["event: ready", "data: {\"taskId\":\"e2e\"}", "", "event: progress", "data: {\"type\":\"session.execution.started\",\"properties\":{\"sessionID\":\"ses-e2e\"}}", "", "event: progress", "data: {\"type\":\"session.tool.input.started\",\"properties\":{\"sessionID\":\"ses-e2e\",\"assistantMessageID\":\"msg-live-e2e\",\"id\":\"tool-read-1\",\"name\":\"read\",\"detail\":\"filePath: src/server.ts\"}}", "", "event: progress", "data: {\"type\":\"session.tool.success\",\"properties\":{\"sessionID\":\"ses-e2e\",\"assistantMessageID\":\"msg-live-e2e\",\"id\":\"tool-read-1\"}}", "", "event: progress", "data: {\"type\":\"session.text.delta\",\"properties\":{\"sessionID\":\"ses-e2e\",\"assistantMessageID\":\"msg-live-e2e\",\"delta\":\"Streaming output from OpenCode\"}}", "", ""].join("\n") }));
  await page.route("**/api/tasks/*/start", async (route) => {
    startedTaskId = route.request().url().split("/").at(-2) ?? ""
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ result: { kind: "started", sessionId: "ses-e2e" } }) })
  })
  await page.route("**/api/tasks/*/follow-up", async (route) => {
    followUpPayload = route.request().postDataJSON() as { text?: string; model?: { providerID: string; id: string } }
    await new Promise<void>((resolve) => { releaseFollowUp = resolve })
    await route.fulfill(failFollowUp
      ? { status: 503, contentType: "application/json", body: JSON.stringify({ error: { message: "OpenCode runtime unavailable" } }) }
      : { status: 200, contentType: "application/json", body: JSON.stringify({ result: { kind: "followed-up", sessionId: "ses-e2e" } }) })
  })

  const title = `Run task ${Date.now()}`
  await page.goto("/board")
  await page.getByRole("button", { name: "New task" }).click()
  await page.getByLabel("Task title").fill(title)
  await page.getByLabel("Project folder").fill("C:\\work\\execution-e2e")
  await page.getByRole("button", { name: "Create task" }).click()
  await page.getByRole("combobox", { name: `Move ${title}` }).selectOption("ready")
  await page.getByRole("button", { name: new RegExp(title) }).click()
  await expect(page.getByRole("button", { name: "Start task" })).toBeEnabled()
  await page.getByRole("button", { name: "Start task" }).click()
  await expect(page.getByRole("region", { name: "Task details" })).toContainText("ses-e2e")
  await expect(page.locator(".task-title-row")).toContainText(title)
  await expect(page.locator(".task-title-row .task-project")).toHaveCount(0)
  await expect(page.getByText("TASK DETAILS", { exact: true })).toHaveCount(0)
  await expect(page.locator(".detail-description")).toHaveCount(0)
  await expect(page.locator(".conversation-assistant")).toHaveCount(2)
  await expect(page.locator(".execution-group")).toHaveCount(1)
  await expect(page.locator(".execution-group > summary")).toContainText("2 operations")
  await expect(page.locator(".conversation-assistant").last()).toContainText("All 22 tests pass.")
  await expect(page.locator(".conversation-assistant").last()).not.toContainText("Inspecting the source tree")
  await expect(page.locator(".conversation-assistant").last()).not.toContainText("Running the tests")
  await page.locator(".task-options").getByLabel("Task options").click()
  await page.locator(".task-options").getByRole("button", { name: "Close task details" }).click()
  await page.reload()
  await page.getByRole("button", { name: new RegExp(title) }).click()
  await expect(page.getByRole("region", { name: "Task details" })).toContainText("ses-e2e")
  await expect(page.locator(".task-title-row")).toContainText(title)
  await expect(page.locator(".task-title-row .task-project")).toHaveCount(0)
  await expect(page.getByText("TASK DETAILS", { exact: true })).toHaveCount(0)
  await expect(page.locator(".detail-description")).toHaveCount(0)
  const taskViewBounds = await page.locator(".task-view").evaluate((element) => {
    const rect = element.getBoundingClientRect()
    return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom }
  })
  expect(taskViewBounds.left).toBe(isMobile ? 0 : 252)
  expect(taskViewBounds.top).toBeGreaterThan(0)
  expect(taskViewBounds.right).toBe(page.viewportSize()!.width)
  expect(taskViewBounds.bottom).toBe(page.viewportSize()!.height)
  expect(await page.locator("body").evaluate((element) => element.style.overflow)).toBe("auto")
  if (isMobile) expect(await page.locator(".conversation-scroll").evaluate((element) => getComputedStyle(element).overscrollBehaviorY)).toBe("none")
  const taskOptions = page.locator(".task-options")
  await expect(taskOptions).not.toHaveAttribute("open", "")
  await expect(page.getByRole("button", { name: "Edit task" })).toHaveCount(0)
  await expect(page.getByText("Task activity", { exact: true })).toHaveCount(0)
  await taskOptions.getByLabel("Task options").click()
  await expect(taskOptions.getByRole("button", { name: "Edit task" })).toBeVisible()
  await expect(taskOptions.getByRole("button", { name: "Delete task" })).toBeVisible()
  const metadata = page.locator(".task-options-section").filter({ hasText: "Task information" })
  await metadata.locator("summary").click()
  await expect(metadata).toContainText("Description")
  await expect(metadata).toContainText("Project directory")
  await expect(metadata).toContainText("Agent")
  const activityDetails = page.locator(".task-options-section").filter({ hasText: "Task activity" })
  await activityDetails.locator("summary").click()
  await expect(activityDetails).toContainText("Updated task:")
  await activityDetails.locator("summary").click()
  await metadata.locator("summary").click()
  await page.locator(".conversation-heading h3").click()
  await expect(taskOptions).not.toHaveAttribute("open", "")
  await taskOptions.getByLabel("Task options").click()
  await expect(taskOptions.getByRole("button", { name: "Edit task" })).toBeVisible()
  await taskOptions.getByLabel("Task options").click()
  const detailPanel = page.locator(".task-detail")
  const followUpForm = page.locator(".follow-up-form")
  await expect(page.getByRole("button", { name: "Send follow-up" })).toHaveCount(0)
  expect(await page.locator(".task-options-section").filter({ hasText: "Task activity" }).evaluate((element) => element.compareDocumentPosition(document.querySelector(".task-conversation")!) & Node.DOCUMENT_POSITION_FOLLOWING)).toBeTruthy()
  await expect(followUpForm).toBeVisible()
  await expect.poll(() => followUpForm.evaluate((form) => { const panel = document.querySelector(".task-detail")!; return Math.abs(form.getBoundingClientRect().bottom - panel.getBoundingClientRect().bottom) < 3 })).toBe(true)
  const conversation = page.locator(".conversation-scroll")
  await conversation.evaluate((element) => { element.style.maxHeight = "180px" })
  await expect.poll(() => conversation.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true)
  await expect.poll(() => conversation.evaluate((element) => element.scrollTop + element.clientHeight >= element.scrollHeight - 2)).toBe(true)
  const latestConversationMessage = conversation.locator(".conversation-message").last()
  await conversation.evaluate((element) => { element.dispatchEvent(new WheelEvent("wheel", { deltaY: -500, bubbles: true })); element.scrollTop = 0 })
  await expect.poll(() => conversation.evaluate((element) => element.scrollTop)).toBe(0)
  const drawerScrollBeforeConversationJump = await detailPanel.evaluate((element) => element.scrollTop)
  await page.locator(".jump-latest-button").click()
  await expect.poll(() => conversation.evaluate((element) => element.scrollTop + element.clientHeight >= element.scrollHeight - 2)).toBe(true)
  expect(await detailPanel.evaluate((element) => element.scrollTop)).toBe(drawerScrollBeforeConversationJump)
  await expect(latestConversationMessage).toBeVisible()
  expect(await page.evaluate(() => window.scrollY)).toBe(0)
  // The 3-second transcript poll must not replace the longer SSE response with a stale partial snapshot.
  await page.waitForTimeout(3_500)
  await expect(page.getByRole("region", { name: "OpenCode conversation" })).toContainText("All 22 tests pass.")
  await expect(page.getByRole("region", { name: "OpenCode conversation" })).toContainText("Streaming output from OpenCode")
  await expect(page.locator(".conversation-heading")).toContainText("Pending save to Foreman")
  const targetMessage = conversation.locator(".conversation-message").filter({ hasText: "2 operations" })
  await targetMessage.waitFor()
  await conversation.evaluate((element, target) => { const message = element.querySelector(target) as HTMLElement; element.scrollTop = message.getBoundingClientRect().top - element.getBoundingClientRect().top + element.scrollTop - 45 }, ".conversation-message:nth-of-type(4)")
  const executionGroup = targetMessage.locator(".execution-group")
  const executionSummary = executionGroup.locator(":scope > summary")
  await executionSummary.evaluate((element) => { const container = element.closest(".conversation-scroll") as HTMLElement; const bounds = container.getBoundingClientRect(); container.scrollTop += element.getBoundingClientRect().top - bounds.top - 24 })
  await expect(executionSummary).toBeInViewport()
  const scrollBeforeClick = await conversation.evaluate((element) => element.scrollTop)
  await executionSummary.click()
  await expect(executionGroup).toHaveJSProperty("open", true)
  await expect.poll(() => conversation.evaluate((element, expected) => Math.abs(element.scrollTop - expected), scrollBeforeClick)).toBeLessThanOrEqual(2)
  const firstTool = targetMessage.locator(".tool-execution").first()
  const firstToolSummary = firstTool.locator(":scope > summary")
  await firstToolSummary.evaluate((element) => { const container = element.closest(".conversation-scroll") as HTMLElement; const bounds = container.getBoundingClientRect(); container.scrollTop += element.getBoundingClientRect().top - bounds.top - 24 })
  const targetTopBeforeClick = await targetMessage.evaluate((element) => element.getBoundingClientRect().top)
  const scrollBeforeToolClick = await conversation.evaluate((element) => element.scrollTop)
  await firstToolSummary.click()
  await expect(firstTool).toHaveJSProperty("open", true)
  await expect.poll(() => conversation.evaluate((element, expected) => Math.abs(element.scrollTop - expected), scrollBeforeToolClick)).toBeLessThanOrEqual(2)
  // A transcript refresh must not reset user-controlled disclosure state.
  await page.waitForTimeout(3_500)
  await expect.poll(() => conversation.evaluate((element, expected) => Math.abs(element.scrollTop - expected), scrollBeforeToolClick)).toBeLessThanOrEqual(2)
  await expect.poll(() => targetMessage.evaluate((element, expected) => Math.abs(element.getBoundingClientRect().top - expected), targetTopBeforeClick)).toBeLessThanOrEqual(2)
  await expect(executionGroup).toHaveJSProperty("open", true)
  await expect(firstTool).toHaveJSProperty("open", true)
  await expect(page.getByRole("heading", { name: "Migration verification" })).toBeVisible()
  await expect(page.locator('.conversation-message:not(.conversation-live) .conversation-model').first()).toContainText('anthropic / claude-sonnet-4-5')
  await expect(page.getByRole("region", { name: "OpenCode conversation" })).toContainText("OpenCode 2.4.2")
  await expect(page.getByRole("heading", { name: "Remaining gaps" })).toBeVisible()
  await expect(page.getByRole("list")).toContainText("Corrupt database startup")
  await expect(page.locator(".message-code")).toContainText("npm test")
  const toolExecution = page.locator(".tool-execution")
  await expect(toolExecution).toHaveCount(2)
  await expect(toolExecution.nth(0)).toContainText("Read file")
  await expect(toolExecution.nth(0)).toContainText("src/server.ts")
  await expect(toolExecution.nth(0)).toContainText("export async function startServer")
  await expect(toolExecution.nth(1)).toContainText("Terminal")
  await expect(toolExecution.nth(1)).toContainText("42 tests passed")
  await page.reload()
  await page.getByRole("button", { name: new RegExp(title) }).click()
  await expect(page.locator(".tool-execution")).toHaveCount(2)
  await expect(page.locator(".tool-execution").first()).toContainText("src/server.ts")
  await taskOptions.getByLabel("Task options").click()
  await metadata.locator("summary").click()
  await expect(page.getByRole("link", { name: "Open in OpenCode" })).toHaveAttribute("href", "http://127.0.0.1:4096/server/aHR0cDovLzEyNy4wLjAuMTo0MDk2/session/ses-e2e")
  await metadata.locator("summary").click()
  await taskOptions.getByLabel("Task options").click()
  const composer = page.getByLabel("Follow up in this session")
  await page.getByLabel("Follow-up model").selectOption(JSON.stringify({ providerID: "openai", id: "gpt-6-codex" }))
  await page.locator(".conversation-scroll").evaluate((element) => { element.scrollTop = 0 })
  await expect.poll(() => page.locator(".conversation-scroll").evaluate((element) => element.scrollTop)).toBe(0)
  await composer.fill("Add regression tests")
  await composer.press("Shift+Enter")
  await expect(composer).toHaveValue("Add regression tests\n")
  await composer.fill("Add regression tests")
  await composer.press("Enter")
  await expect.poll(() => page.locator(".conversation-scroll").evaluate((element) => element.scrollTop + element.clientHeight >= element.scrollHeight - 2)).toBe(true)
  expect(followUpPayload).toEqual({ text: "Add regression tests", model: { providerID: "openai", id: "gpt-6-codex" } })
  await expect(page.locator(".live-progress")).toBeVisible()
  await expect(page.locator(".live-progress")).toHaveCount(1)
  await expect(composer).toBeDisabled()
  await expect(page.locator(".live-progress .live-progress-dot")).toBeVisible()
  releaseFollowUp()
  await expect(page.locator(".live-progress")).toBeVisible()
  await expect(page.locator(".live-progress")).toHaveCount(1)
  await expect(page.getByRole("region", { name: "OpenCode conversation" })).toContainText("Add regression tests")
  await expect(page.locator(".conversation-scroll")).toContainText("Running follow-up tool output")
  await expect.poll(() => page.locator(".conversation-scroll").evaluate((element) => element.scrollTop + element.clientHeight >= element.scrollHeight - 2), { timeout: 6000 }).toBe(true)
  failFollowUp = true
  await composer.fill("This request should fail")
  await composer.press("Enter")
  await expect(page.locator(".live-progress")).toContainText("Sending request to OpenCode")
  releaseFollowUp()
  await expect(page.getByRole("region", { name: "OpenCode conversation" }).getByRole("status")).toContainText("Could not send request: OpenCode runtime unavailable")
  await expect(composer).toBeEnabled()
  await page.locator(".task-options").getByLabel("Task options").click()
  await page.locator(".task-options").getByRole("button", { name: "Close task details" }).click()
  expect(await page.locator("body").evaluate((element) => element.style.overflow)).toBe("")
  await page.getByRole("button", { name: new RegExp(title) }).click()
  await expect(page.getByRole("region", { name: "Task details" })).toBeVisible()
  await page.getByRole("button", { name: "Application version" }).click()
  await expect(page.getByRole("region", { name: "Task details" })).toHaveCount(0)
  if (isMobile) {
    await page.getByRole("button", { name: new RegExp(title) }).click()
    await expect(page.locator(".task-view")).toBeVisible()
    await page.locator(".conversation-scroll").evaluate((element) => { element.scrollTop = 0 })
    const reload = page.waitForNavigation({ waitUntil: "domcontentloaded" })
    await page.locator(".task-view").evaluate((element) => {
      const makeTouch = (clientY: number) => new Touch({ identifier: 1, target: element, clientX: 80, clientY })
      element.dispatchEvent(new TouchEvent("touchstart", { bubbles: true, touches: [makeTouch(80)], changedTouches: [makeTouch(80)] }))
      element.dispatchEvent(new TouchEvent("touchend", { bubbles: true, touches: [], changedTouches: [makeTouch(205)] }))
    })
    await reload
    await expect(page.getByRole("heading", { name: "Board", exact: true })).toBeVisible()
  }
})

test("resends a failed initial prompt in the existing session without starting another", async ({ page }) => {
  let taskId = ""
  let promptState: "failed" | "sent" = "failed"
  let resendCalls = 0
  let startCalls = 0
  await page.route("**/api/runtime", (route) => route.fulfill({
    status: 200, contentType: "application/json", body: JSON.stringify({ runtime: { status: "connected", mode: "external", version: "2.4.2" } }),
  }))
  await page.route("**/api/tasks", async (route) => {
    if (route.request().method() === "POST") {
      const response = await route.fetch()
      const payload = await response.json() as { task: { id: string } }
      taskId = payload.task.id
      return route.fulfill({ response, json: payload })
    }
    const response = await route.fetch()
    const payload = await response.json() as { tasks: Array<Record<string, unknown>> }
    payload.tasks = payload.tasks.map((task) => task.id === taskId
      ? { ...task, column: "doing", sessionID: "ses-existing", initialPromptState: promptState, lastError: promptState === "failed" ? "Initial prompt rejected" : undefined }
      : task)
    await route.fulfill({ response, json: payload })
  })
  await page.route("**/api/tasks/*", async (route) => {
    if (route.request().method() !== "GET") return route.continue()
    const response = await route.fetch()
    const payload = await response.json() as { task: Record<string, unknown>; activity: unknown[]; messages?: unknown[] }
    if (payload.task.id === taskId) {
      payload.task = { ...payload.task, column: "doing", sessionID: "ses-existing", initialPromptState: promptState, lastError: promptState === "failed" ? "Initial prompt rejected" : undefined }
    }
    await route.fulfill({ response, json: payload })
  })
  await page.route("**/api/tasks/*/start", async (route) => {
    startCalls++
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ result: { kind: "started", sessionId: "ses-should-not-exist" } }) })
  })
  await page.route("**/api/tasks/*/resend", async (route) => {
    resendCalls++
    promptState = "sent"
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ result: { kind: "resent", sessionId: "ses-existing" } }) })
  })

  const title = `Resend prompt ${Date.now()}`
  await page.goto("/board")
  await page.getByRole("button", { name: "New task" }).click()
  await page.getByLabel("Task title").fill(title)
  await page.getByLabel("Project folder").fill("C:\\work\\resend-e2e")
  await page.getByRole("button", { name: "Create task" }).click()
  await page.getByRole("button", { name: new RegExp(title) }).click()
  await expect(page.getByRole("region", { name: "Task details" })).toContainText("ses-existing")
  await expect(page.getByRole("button", { name: "Resend initial prompt" })).toBeVisible()
  await page.getByRole("button", { name: "Resend initial prompt" }).click()
  await expect(page.getByRole("region", { name: "Task details" })).toContainText("ses-existing")
  expect(resendCalls).toBe(1)
  expect(startCalls).toBe(0)
})

test("shows Inbox permissions and questions and sends only explicit human responses", async ({ page }) => {
  let permissionResolved = false
  let questionAnswered = false
  await page.route("**/api/runtime", (route) => route.fulfill({
    status: 200, contentType: "application/json", body: JSON.stringify({ runtime: { status: "connected", mode: "external", version: "2.4.2" } }),
  }))
  await page.route("**/api/inbox", (route) => route.fulfill({
    status: 200, contentType: "application/json", body: JSON.stringify({ items: [
      ...(!permissionResolved ? [{ id: "permission:perm-e2e", kind: "permission", task: { id: "task-e2e", title: "Write configuration", projectDirectory: "C:\\work\\demo" }, sessionId: "ses-e2e", title: "write file", permission: { id: "perm-e2e", sessionId: "ses-e2e", title: "write file", metadata: { message: "Allow OpenCode to write config.json?", resources: ["config.json"] } } }] : []),
      ...(!questionAnswered ? [{ id: "question:form-e2e", kind: "question", task: { id: "task-e2e", title: "Choose deployment target", projectDirectory: "C:\\work\\demo" }, sessionId: "ses-e2e", title: "OpenCode needs your input", question: { id: "form-e2e", sessionId: "ses-e2e", questions: [{ key: "target", question: "Select target", options: ["Staging", "Production"] }] } }] : []),
    ] }),
  }))
  await page.route("**/api/inbox/permissions/perm-e2e/reply", async (route) => {
    expect(route.request().postDataJSON()).toEqual({ response: "once" })
    permissionResolved = true
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ resolved: true }) })
  })
  await page.route("**/api/inbox/questions/form-e2e/reply", async (route) => {
    expect(route.request().postDataJSON()).toEqual({ answers: [["Staging"]] })
    questionAnswered = true
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ resolved: true }) })
  })

  await page.goto("/inbox")
  await expect(page.getByRole("heading", { name: "Inbox", exact: true })).toBeVisible()
  await expect(page.getByRole("heading", { name: "What needs your decision?" })).toBeVisible()
  await expect(page.getByRole("group", { name: "Filter inbox items" })).toContainText("Permissions")
  await page.getByRole("group", { name: "Filter inbox items" }).getByRole("button", { name: /Questions/ }).click()
  await expect(page.getByText("Allow OpenCode to write config.json?")).toHaveCount(0)
  await expect(page.getByText("Select target")).toBeVisible()
  await page.getByRole("group", { name: "Filter inbox items" }).getByRole("button", { name: /All/ }).click()
  await page.getByRole("textbox", { name: "Search inbox" }).fill("configuration")
  await expect(page.getByText("Allow OpenCode to write config.json?")).toBeVisible()
  await expect(page.getByText("Select target")).toHaveCount(0)
  await page.getByRole("textbox", { name: "Search inbox" }).fill("")
  await expect(page.getByText("Allow OpenCode to write config.json?")).toBeVisible()
  await expect(page.getByText("Select target")).toBeVisible()
  await page.getByRole("button", { name: "Allow once" }).click()
  await expect(page.getByText("Allow OpenCode to write config.json?")).toHaveCount(0)
  await page.getByLabel("Select target").selectOption("Staging")
  await page.getByRole("button", { name: "Send answers to OpenCode" }).click()
  await expect(page.getByRole("heading", { name: "Nothing needs your attention" })).toBeVisible()
  expect(permissionResolved).toBe(true)
  expect(questionAnswered).toBe(true)
})

test("prioritizes OpenCode setup, explains startup failures and keeps system health visible on Settings", async ({ page }) => {
  await page.route("**/api/runtime", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
    runtime: { status: "stale", mode: "managed", version: "2.4.2", reason: "Windows OpenCode server did not become healthy within 20000 ms" },
    settings: { mode: "external", endpoint: "https://opencode.example.test", username: "dev", credentialRequired: true, autoConnect: false, updatedAt: 1 },
  }) }))
  await page.route("**/api/health", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
    status: "ok", server: { status: "ready", uptimeSeconds: 120, nodeVersion: "v22.23.5" },
    database: { status: "ready", schemaVersion: 7 }, runtime: { status: "stale", mode: "external", version: "2.4.2" },
  }) }))
  await page.goto("/settings")
  await expect(page.getByRole("heading", { name: "Connect OpenCode" })).toBeVisible()
  await expect(page.getByText("OpenCode did not finish starting")).toBeVisible()
  await expect(page.getByText(/local server did not become ready in time/)).toBeVisible()
  await expect(page.getByText("Windows OpenCode server did not become healthy within 20000 ms")).not.toBeVisible()
  await page.getByText("Technical details").click()
  await expect(page.getByText("Windows OpenCode server did not become healthy within 20000 ms")).toBeVisible()
  await expect(page.getByText("Foreman server")).toBeVisible()
  await expect(page.getByText("Local database", { exact: true })).toBeVisible()
  await expect(page.getByText("OpenCode", { exact: true }).last()).toBeVisible()
  await expect(page.locator(".runtime-status-chip")).toContainText("Connection issue")
  await expect(page.getByText(/A password is required again/)).toBeVisible()
  await expect(page.getByRole("button", { name: "Reconnect" })).toBeDisabled()
  await expect(page.locator(".backup-disclosure")).not.toHaveAttribute("open", "")
})

test("discovers models, saves a Foreman default and offers task-level model overrides", async ({ page }) => {
  const selectedDefault = { providerID: "anthropic", id: "claude-sonnet-4-5" }
  let savedModel: unknown
  let createdTask: Record<string, unknown> | undefined
  await page.route("**/api/runtime", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
    runtime: { status: "connected", mode: "external", version: "2.4.2" },
  }) }))
  await page.route("**/api/runtime/models", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
    models: [
      { providerID: "anthropic", providerName: "Anthropic", id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" },
      { providerID: "opencode", providerName: "OpenCode", id: "seaglass-alpha-free", name: "Seaglass Alpha Free" },
    ],
    openCodeDefaultModel: { providerID: "opencode", id: "seaglass-alpha-free" },
  }) }))
  await page.route("**/api/runtime/model-settings", async (route) => {
    savedModel = (route.request().postDataJSON() as { defaultModel: unknown }).defaultModel
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ defaultModel: savedModel }) })
  })
  await page.goto("/settings")
  await expect(page.getByLabel("Foreman default model")).toContainText("Claude Sonnet 4.5")
  await page.getByLabel("Foreman default model").selectOption(JSON.stringify(selectedDefault))
  await page.getByRole("button", { name: "Save model preference" }).click()
  expect(savedModel).toEqual(selectedDefault)

  await page.goto("/board")
  await page.getByRole("button", { name: "New task" }).click()
  await page.getByLabel("Task title").fill("Use a selected model")
  await page.getByLabel("Project folder").fill("C:\\work\\model-e2e")
  await page.getByLabel("Task model override").selectOption(JSON.stringify({ providerID: "opencode", id: "seaglass-alpha-free" }))
  await page.route("**/api/tasks", async (route) => {
    if (route.request().method() !== "POST") return route.continue()
    createdTask = route.request().postDataJSON() as Record<string, unknown>
    await route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ task: {
      id: "task-model-e2e", title: "Use a selected model", projectDirectory: "C:\\work\\model-e2e", column: "todo", createdAt: 1, updatedAt: 1,
      model: (createdTask.model as object),
    } }) })
  })
  await page.getByRole("button", { name: "Create task" }).click()
  await expect.poll(() => createdTask?.model).toEqual({ providerID: "opencode", id: "seaglass-alpha-free" })
})

test("downloads a backup and requires a verified preview plus confirmation before restore", async ({ page }) => {
  let confirmedToken = ""
  await page.route("**/api/backup", (route) => route.fulfill({ status: 200, contentType: "application/vnd.foreman.backup", body: Buffer.from("FOREMAN-BACKUP-TEST") }))
  await page.route("**/api/backup/preview", async (route) => {
    expect(route.request().headers()["content-type"]).toContain("application/vnd.foreman.backup")
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ preview: {
      token: "restore-preview-token", manifest: { createdAt: "2026-11-28T00:00:00.000Z", schemaVersion: 7, databaseBytes: 4096 },
      counts: { tasks: 12, projects: 3, activities: 48 }, expiresInSeconds: 600,
    } }) })
  })
  await page.route("**/api/backup/restore", async (route) => {
    confirmedToken = (route.request().postDataJSON() as { token: string }).token
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ result: { restored: true, rollbackAvailable: true } }) })
  })
  await page.goto("/settings")
  await page.locator(".backup-disclosure > summary").click()
  await expect(page.getByRole("heading", { name: "Protect your workspace" })).toBeVisible()
  const download = page.waitForEvent("download")
  await page.getByRole("button", { name: "Download backup" }).click()
  expect((await download).suggestedFilename()).toMatch(/foreman-backup-.*\.fbackup/)

  await page.getByLabel("Restore from backup").setInputFiles({ name: "safe-copy.fbackup", mimeType: "application/vnd.foreman.backup", buffer: Buffer.from("test archive") })
  await expect(page.getByText("Backup verified")).toBeVisible()
  await expect(page.getByText("12 tasks")).toBeVisible()
  page.once("dialog", (dialog) => dialog.accept())
  await page.getByRole("button", { name: "Confirm restore" }).click()
  await expect(page.getByText("Restore completed. Your previous database was retained as a rollback copy.")).toBeVisible()
  expect(confirmedToken).toBe("restore-preview-token")
})

test("discovers connected OpenCode projects and imports them without removing manual project entry", async ({ page }) => {
  let imported = false
  await page.route("**/api/runtime", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ runtime: { status: "connected", mode: "external", version: "2.4.2" } }) }))
  await page.route("**/api/projects", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ projects: imported ? [{ id: "project-alpha", name: "Alpha", directory: "C:\\work\\alpha", createdAt: 1, updatedAt: 1 }] : [] }) }))
  await page.route("**/api/projects/discover", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ projects: [{ directory: "C:\\work\\alpha", name: "Alpha" }] }) }))
  await page.route("**/api/projects/import", async (route) => {
    expect(route.request().postDataJSON()).toEqual({ directory: "C:\\work\\alpha" })
    imported = true
    await route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ imported: true, project: { id: "project-alpha", name: "Alpha", directory: "C:\\work\\alpha", createdAt: 1, updatedAt: 1 } }) })
  })
  await page.goto("/projects")
  await expect(page.getByRole("heading", { name: "Everything starts with a project" })).toBeVisible()
  await page.getByText("Import from OpenCode").click()
  await expect(page.getByRole("heading", { name: "OpenCode projects" })).toBeVisible()
  await expect(page.getByText("C:\\work\\alpha")).toBeVisible()
  await page.locator(".discovered-project-row").getByRole("button", { name: "＋ Add project" }).click()
  await expect(page.getByRole("heading", { name: "Alpha", exact: true })).toBeVisible()
  await page.locator(".project-import-filters button:nth-child(3)").click()
  await expect(page.locator(".discovered-project-row")).toHaveCount(1)
  await page.locator(".project-import-filters button:nth-child(2)").click()
  await expect(page.getByText("No matching projects")).toBeVisible()
  await page.getByText("＋ Add manually").click()
  await expect(page.getByLabel("Project name")).toBeVisible()
})
