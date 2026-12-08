import { describe, expect, it, vi } from "vitest";
import {
  buildMonidTools,
  MONID_BALANCE_TOOL_NAME,
  MONID_DISCOVER_TOOL_NAME,
  MONID_FREE_SOCIAL_ENDPOINTS,
  MONID_INSPECT_TOOL_NAME,
  MONID_RUN_TOOL_NAME,
  normalizeMonidEndpoint,
  normalizeMonidProvider,
  normalizeMonidRunInput,
  runMonidTool,
} from "./monid-tools.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("monid-tools", () => {
  it("builds all four Monid tools and lists all 22 free sft social endpoints", () => {
    const tools = buildMonidTools();
    expect(tools.map((t) => t.name)).toEqual([
      MONID_DISCOVER_TOOL_NAME,
      MONID_INSPECT_TOOL_NAME,
      MONID_RUN_TOOL_NAME,
      MONID_BALANCE_TOOL_NAME,
    ]);
    expect(MONID_FREE_SOCIAL_ENDPOINTS).toHaveLength(22);
    expect(MONID_FREE_SOCIAL_ENDPOINTS.every((e) => e.provider === "sft")).toBe(true);
    expect(MONID_FREE_SOCIAL_ENDPOINTS.every((e) => e.endpoint.startsWith("/free/"))).toBe(true);
  });

  it("normalizes providers, endpoints, and run inputs safely", () => {
    expect(normalizeMonidProvider(" SFT ")).toBe("sft");
    expect(normalizeMonidProvider("../bad")).toBe("");
    expect(normalizeMonidEndpoint("free/reddit/search")).toBe("/free/reddit/search");
    expect(normalizeMonidEndpoint("/free/tiktok/search")).toBe("/free/tiktok/search");
    expect(normalizeMonidEndpoint("/free/../secret")).toBe("");

    expect(normalizeMonidRunInput({ queryParams: { q: "claude" } })).toEqual({
      queryParams: { q: "claude" },
    });
    expect(normalizeMonidRunInput({ query: "claude code" })).toEqual({
      body: { query: "claude code" },
    });
    expect(normalizeMonidRunInput({})).toEqual({});
  });

  it("returns a helpful error when API key is missing", async () => {
    const res = JSON.parse(await runMonidTool(MONID_DISCOVER_TOOL_NAME, { q: "reddit" }, ""));
    expect(res.ok).toBe(false);
    expect(res.error).toContain("Monid API key");
  });

  it("calls POST /v1/discover/endpoints with query and category", async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse({
        total: 1,
        items: [{ provider: "sft", endpoint: "/free/reddit/search", score: 0.95 }],
      }),
    );
    const raw = await runMonidTool(
      MONID_DISCOVER_TOOL_NAME,
      { q: "free reddit search", category: "sft", limit: 5 },
      "monid_test_key",
      { fetchFn: fetchFn as unknown as typeof fetch },
    );
    const parsed = JSON.parse(raw);
    expect(parsed.ok).toBe(true);
    expect(parsed.items).toHaveLength(1);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.monid.ai/v1/discover/endpoints");
    expect(JSON.parse(String(init.body))).toEqual({
      q: "free reddit search",
      limit: 5,
      category: "sft",
    });
  });

  it("calls POST /v1/inspect with normalized provider and endpoint", async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse({
        provider: "sft",
        endpoint: "/free/youtube/transcript",
        method: "GET",
        price: { type: "PER_CALL", amount: { value: 0, currency: "USD" } },
      }),
    );
    const raw = await runMonidTool(
      MONID_INSPECT_TOOL_NAME,
      { provider: "SFT", endpoint: "free/youtube/transcript" },
      "monid_test_key",
      { fetchFn: fetchFn as unknown as typeof fetch },
    );
    const parsed = JSON.parse(raw);
    expect(parsed.ok).toBe(true);
    expect(parsed.method).toBe("GET");
    const [, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({
      provider: "sft",
      endpoint: "/free/youtube/transcript",
    });
  });

  it("defaults maxCost to 0 on /free/* endpoints and polls async 202 runs to completion", async () => {
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ runId: "run_123", status: "RUNNING" }, 202))
      .mockResolvedValueOnce(
        jsonResponse({
          runId: "run_123",
          status: "COMPLETED",
          cost: { value: 0, currency: "USD" },
          output: { posts: [{ title: "Claude Code tip" }] },
        }),
      );

    const raw = await runMonidTool(
      MONID_RUN_TOOL_NAME,
      {
        provider: "sft",
        endpoint: "/free/reddit/search",
        input: { queryParams: { query: "claude code" } },
      },
      "monid_test_key",
      { fetchFn: fetchFn as unknown as typeof fetch, pollIntervalMs: 0 },
    );
    const parsed = JSON.parse(raw);
    expect(parsed.ok).toBe(true);
    expect(parsed.runId).toBe("run_123");
    expect(parsed.output).toEqual({ posts: [{ title: "Claude Code tip" }] });
    expect(fetchFn).toHaveBeenCalledTimes(2);
    const [, firstInit] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(firstInit.body))).toEqual({
      provider: "sft",
      endpoint: "/free/reddit/search",
      input: { queryParams: { query: "claude code" } },
      maxCost: 0,
    });
    const [pollUrl] = fetchFn.mock.calls[1] as unknown as [string];
    expect(pollUrl).toBe("https://api.monid.ai/v1/runs/run_123");
  });

  it("surfaces BLOCKED runs and upstream provider HTTP errors cleanly", async () => {
    const blockedFetch = vi.fn(async () =>
      jsonResponse({ runId: "run_b", status: "BLOCKED", reason: "Budget cap reached" }),
    );
    const blocked = JSON.parse(
      await runMonidTool(
        MONID_RUN_TOOL_NAME,
        { provider: "exa", endpoint: "/search", input: { body: { query: "ai" } }, maxCost: 0.01 },
        "monid_test_key",
        { fetchFn: blockedFetch as unknown as typeof fetch },
      ),
    );
    expect(blocked.ok).toBe(false);
    expect(blocked.runStatus).toBe("BLOCKED");
    expect(blocked.error).toContain("Budget cap reached");

    const providerErrFetch = vi.fn(async () =>
      jsonResponse({
        runId: "run_429",
        status: "COMPLETED",
        providerResponse: { httpStatus: 429, error: { message: "Free hourly limit reached" } },
      }),
    );
    const providerErr = JSON.parse(
      await runMonidTool(
        MONID_RUN_TOOL_NAME,
        { provider: "sft", endpoint: "/free/tiktok/search", input: { queryParams: { q: "ai" } } },
        "monid_test_key",
        { fetchFn: providerErrFetch as unknown as typeof fetch },
      ),
    );
    expect(providerErr.ok).toBe(false);
    expect(providerErr.providerHttpStatus).toBe(429);
    expect(providerErr.error).toContain("Free hourly limit reached");
  });

  it("checks live wallet balance via GET /v1/wallet/balance", async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse({
        balance: { value: 1.0, currency: "USD" },
        held: { value: 0, currency: "USD" },
      }),
    );
    const parsed = JSON.parse(
      await runMonidTool(MONID_BALANCE_TOOL_NAME, {}, "monid_test_key", {
        fetchFn: fetchFn as unknown as typeof fetch,
      }),
    );
    expect(parsed.ok).toBe(true);
    expect(parsed.balance).toEqual({ value: 1.0, currency: "USD" });
  });
});
