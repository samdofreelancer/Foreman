import { describe, expect, it, vi } from "vitest"
import { RemoteManagedOpenCodeProcess } from "../src/adapters/opencode/remote-managed-process"

describe("RemoteManagedOpenCodeProcess", () => {
  it("asks the Windows host agent to start OpenCode and validates the returned endpoint", async () => {
    const request = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ endpoint: "https://host.docker.internal:4320/opencode", token: "d".repeat(64) }), { status: 200 }))
      .mockResolvedValueOnce(new Response("", { status: 200 }))
    const healthCheck = vi.fn().mockResolvedValue(true)
    const managed = new RemoteManagedOpenCodeProcess({ baseUrl: "https://host.docker.internal:4320/", token: "a".repeat(64), request })

    await expect(managed.start({ username: "opencode", password: "secret", healthCheck })).resolves.toBe("https://host.docker.internal:4320/opencode")
    expect(request).toHaveBeenCalledWith("https://host.docker.internal:4320/runtime/start", expect.objectContaining({
      method: "POST", headers: expect.objectContaining({ authorization: `Bearer ${"a".repeat(64)}` }), body: "{}",
    }))
    expect(JSON.parse(request.mock.calls[0][1].body)).toEqual({})
    expect(request.mock.calls[0][1].body).not.toContain("secret")
    expect(managed.url).not.toContain("d".repeat(64))
    expect(managed.authorizationHeader).toBe(`Bearer ${"d".repeat(64)}`)
    expect(healthCheck).toHaveBeenCalledWith("https://host.docker.internal:4320/opencode")
    await managed.stop()
    expect(request).toHaveBeenLastCalledWith("https://host.docker.internal:4320/runtime/stop", expect.objectContaining({ method: "POST" }))
    expect(managed.authorizationHeader).toBeUndefined()
  })

  it("stops a server when its OpenCode health check fails", async () => {
    const request = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ endpoint: "https://host.docker.internal:4320/opencode", token: "e".repeat(64) }), { status: 200 }))
      .mockResolvedValueOnce(new Response("", { status: 200 }))
    const managed = new RemoteManagedOpenCodeProcess({ baseUrl: "https://host.docker.internal:4320", token: "b".repeat(64), request, startupTimeoutMs: 0 })

    await expect(managed.start({ username: "opencode", password: "secret", healthCheck: async () => false })).rejects.toThrow("did not become healthy within 0 ms")
    expect(request).toHaveBeenLastCalledWith("https://host.docker.internal:4320/runtime/stop", expect.any(Object))
  })

  it("retries transient health-check failures until OpenCode finishes starting", async () => {
    const request = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        endpoint: "https://host.docker.internal:4320/opencode", token: "f".repeat(64),
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response("", { status: 200 }))
    const healthCheck = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    const managed = new RemoteManagedOpenCodeProcess({
      baseUrl: "https://host.docker.internal:4320", token: "c".repeat(64), request, startupTimeoutMs: 1_000, pollIntervalMs: 1,
    })

    await expect(managed.start({ username: "opencode", password: "secret", healthCheck }))
      .resolves.toBe("https://host.docker.internal:4320/opencode")
    expect(healthCheck).toHaveBeenCalledTimes(3)
    expect(request).toHaveBeenCalledTimes(1)
    await managed.stop()
  })

  it("fails immediately for an unsupported OpenCode version instead of retrying", async () => {
    const request = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({
      endpoint: "https://host.docker.internal:4320/opencode", token: "a".repeat(64),
    }), { status: 200 }))
    const healthCheck = vi.fn().mockRejectedValue(Object.assign(new Error("Unsupported version"), { code: "UNSUPPORTED_RUNTIME_VERSION" }))
    const managed = new RemoteManagedOpenCodeProcess({ baseUrl: "https://host.docker.internal:4320", token: "d".repeat(64), request })

    await expect(managed.start({ username: "opencode", password: "secret", healthCheck })).rejects.toThrow("Unsupported version")
    expect(healthCheck).toHaveBeenCalledTimes(1)
    expect(request).toHaveBeenLastCalledWith("https://host.docker.internal:4320/runtime/stop", expect.any(Object))
  })

  it("fails closed when the host agent token is missing", async () => {
    const request = vi.fn()
    const managed = new RemoteManagedOpenCodeProcess({ baseUrl: "https://host.docker.internal:4320", token: "", request })
    await expect(managed.start({ username: "opencode", password: "secret", healthCheck: async () => true })).rejects.toThrow("FOREMAN_HOST_AGENT_TOKEN is not configured")
    expect(request).not.toHaveBeenCalled()
  })
})
