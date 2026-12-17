import { describe, expect, it, vi } from "vitest";
import { createUpdaterClient } from "./updater-client.js";

function jsonResponse(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("createUpdaterClient", () => {
  it("returns manual CLI fallback instructions when sidecar env is unset", async () => {
    const client = createUpdaterClient({ revision: "abc1234" });
    const status = await client.status();
    expect(status.supported).toBe(false);
    expect(status.installKind).toBe("compose");
    expect(status.manualCommands).toContain("./scripts/update.sh");
    expect(status.revision).toBe("abc1234");

    const check = await client.check();
    expect(check.status).toBe("unavailable");
  });

  it("proxies /state, /plan, and /apply with bearer auth", async () => {
    const fetchImpl = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer super-secret-token");
      if (url.endsWith("/state")) {
        return jsonResponse({
          image: "ghcr.io/gogibeta/rakazo/app",
          currentTag: "local-1111111111111111111111111111111111111111",
          previousTag: "local-0000000000000000000000000000000000000000",
          running: false,
          lastRun: null,
          checkout: {
            available: true,
            commit: "1111111111111111111111111111111111111111",
            branch: "main",
            remoteUrl: "https://github.com/gogibeta/rakazo",
            dirty: false,
            dirtyPaths: [],
          },
        });
      }
      if (url.endsWith("/plan")) {
        return jsonResponse({
          strategy: "build",
          reason: "A fork builds locally.",
          currentTag: "local-1111111111111111111111111111111111111111",
          previousTag: null,
          targetTag: null,
          targetCommit: "2222222222222222222222222222222222222222",
          upToDate: false,
          checkout: {
            available: true,
            commit: "1111111111111111111111111111111111111111",
            branch: "main",
            remoteUrl: "https://github.com/gogibeta/rakazo",
            dirty: false,
            dirtyPaths: [],
          },
        });
      }
      return jsonResponse({
        startedAt: "2026-12-16T22:00:00.000Z",
        finishedAt: "2026-12-16T22:01:00.000Z",
        ok: true,
        fromCommit: "1111111111111111111111111111111111111111",
        toCommit: "2222222222222222222222222222222222222222",
        fromTag: "local-1111111111111111111111111111111111111111",
        toTag: "local-2222222222222222222222222222222222222222",
        strategy: "build",
        repoUrl: "https://github.com/gogibeta/rakazo",
        branch: "main",
        restart: "recreated",
        restartAdvice: "Done",
        error: null,
        steps: [],
      });
    });

    const client = createUpdaterClient({
      updaterUrl: "http://updater:7092/",
      updaterToken: "super-secret-token",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    const status = await client.status();
    expect(status.supported).toBe(true);
    expect(status.canRollback).toBe(true);
    expect(status.installKind).toBe("sidecar");

    const check = await client.check({});
    expect(check.status).toBe("available");
    expect(check.targetCommit).toBe("2222222222222222222222222222222222222222");

    const run = await client.apply({});
    expect(run.ok).toBe(true);
    expect(run.restart).toBe("recreated");
  });

  it("surfaces sidecar refusal messages cleanly", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ error: "The server checkout has uncommitted changes." }, 409),
    );
    const client = createUpdaterClient({
      updaterUrl: "http://updater:7092",
      updaterToken: "token",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await expect(client.apply({})).rejects.toThrow("The server checkout has uncommitted changes.");
  });
});
