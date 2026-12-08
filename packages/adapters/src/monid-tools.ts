import type { ConnectorTool } from "@rakazo/adapter-kit";
import { z } from "zod";
import { combineSignals } from "./connector-safety.js";

export const MONID_DISCOVER_TOOL_NAME = "monid_discover";
export const MONID_INSPECT_TOOL_NAME = "monid_inspect";
export const MONID_RUN_TOOL_NAME = "monid_run";
export const MONID_BALANCE_TOOL_NAME = "monid_balance";

const MONID_API_BASE = "https://api.monid.ai/v1";
const USER_AGENT = "Rakazo/0.1 (+https://github.com/elie222/rakazo; monid tools)";
const MAX_MONID_OUTPUT_CHARS = 24_000;
const TERMINAL_RUN_STATUSES = new Set(["COMPLETED", "FAILED", "BLOCKED", "STOPPED", "TIMED_OUT"]);

export const MONID_FREE_SOCIAL_ENDPOINTS = [
  // Reddit (5)
  { provider: "sft", endpoint: "/free/reddit/search", label: "Reddit Search" },
  { provider: "sft", endpoint: "/free/reddit/subreddit-posts", label: "Subreddit Posts" },
  { provider: "sft", endpoint: "/free/reddit/post", label: "Reddit Post" },
  { provider: "sft", endpoint: "/free/reddit/comments", label: "Reddit Comments" },
  { provider: "sft", endpoint: "/free/reddit/user", label: "Reddit User" },
  // TikTok (6)
  { provider: "sft", endpoint: "/free/tiktok/search", label: "TikTok Search" },
  { provider: "sft", endpoint: "/free/tiktok/profile", label: "TikTok Profile" },
  { provider: "sft", endpoint: "/free/tiktok/videos", label: "TikTok Videos" },
  { provider: "sft", endpoint: "/free/tiktok/video", label: "TikTok Video" },
  { provider: "sft", endpoint: "/free/tiktok/comments", label: "TikTok Comments" },
  { provider: "sft", endpoint: "/free/tiktok/transcript", label: "TikTok Transcript" },
  // YouTube (6)
  { provider: "sft", endpoint: "/free/youtube/search", label: "YouTube Search" },
  { provider: "sft", endpoint: "/free/youtube/video", label: "YouTube Video" },
  { provider: "sft", endpoint: "/free/youtube/transcript", label: "YouTube Transcript" },
  { provider: "sft", endpoint: "/free/youtube/comments", label: "YouTube Comments" },
  { provider: "sft", endpoint: "/free/youtube/channel", label: "YouTube Channel" },
  { provider: "sft", endpoint: "/free/youtube/channel-videos", label: "YouTube Channel Videos" },
  // Instagram (4)
  { provider: "sft", endpoint: "/free/instagram/profile", label: "Instagram Profile" },
  { provider: "sft", endpoint: "/free/instagram/posts", label: "Instagram Posts" },
  { provider: "sft", endpoint: "/free/instagram/reels", label: "Instagram Reels" },
  { provider: "sft", endpoint: "/free/instagram/comments", label: "Instagram Comments" },
  // LinkedIn (1)
  { provider: "sft", endpoint: "/free/linkedin/search", label: "LinkedIn People Search" },
] as const;

const SAFE_PROVIDER_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const SAFE_ENDPOINT_RE = /^\/?[A-Za-z0-9._~:/@-]{1,256}$/;

const monidRunSchema = z.object({
  runId: z.string().optional(),
  status: z.string(),
  output: z.unknown().optional(),
  cost: z.unknown().optional(),
  price: z.unknown().optional(),
  reason: z.string().optional(),
  providerResponse: z
    .object({
      httpStatus: z.number().optional(),
      error: z.unknown().optional(),
    })
    .optional(),
});

const monidErrorSchema = z.object({
  message: z.string().optional(),
  errorCode: z.string().optional(),
  code: z.string().optional(),
});

type MonidRun = z.infer<typeof monidRunSchema>;

function truncateJsonPayload(value: unknown, maxChars = MAX_MONID_OUTPUT_CHARS): string {
  const raw = JSON.stringify(value);
  if (raw.length <= maxChars) return raw;
  return `${raw.slice(0, maxChars)}\n... [truncated ${raw.length - maxChars} chars; narrow query parameters or filter inside code_mode]`;
}

export function normalizeMonidEndpoint(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("..") || !SAFE_ENDPOINT_RE.test(trimmed)) return "";
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

export function normalizeMonidProvider(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || !SAFE_PROVIDER_RE.test(trimmed)) return "";
  return trimmed;
}

export function normalizeMonidRunInput(rawInput: unknown): {
  body?: Record<string, unknown>;
  queryParams?: Record<string, unknown>;
  pathParams?: Record<string, unknown>;
} {
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) return {};
  const record = rawInput as Record<string, unknown>;
  const hasStructuredKey = "body" in record || "queryParams" in record || "pathParams" in record;
  if (hasStructuredKey) {
    const out: {
      body?: Record<string, unknown>;
      queryParams?: Record<string, unknown>;
      pathParams?: Record<string, unknown>;
    } = {};
    if (record.body && typeof record.body === "object" && !Array.isArray(record.body)) {
      out.body = record.body as Record<string, unknown>;
    }
    if (
      record.queryParams &&
      typeof record.queryParams === "object" &&
      !Array.isArray(record.queryParams)
    ) {
      out.queryParams = record.queryParams as Record<string, unknown>;
    }
    if (
      record.pathParams &&
      typeof record.pathParams === "object" &&
      !Array.isArray(record.pathParams)
    ) {
      out.pathParams = record.pathParams as Record<string, unknown>;
    }
    return out;
  }
  if (Object.keys(record).length === 0) return {};
  return { body: record };
}

function formatProviderError(error: unknown): string {
  if (typeof error === "string") return error.slice(0, 300);
  if (error && typeof error === "object") {
    const rec = error as Record<string, unknown>;
    for (const field of ["message", "error", "detail"]) {
      if (typeof rec[field] === "string" && rec[field].trim()) {
        return rec[field].trim().slice(0, 300);
      }
    }
    try {
      return JSON.stringify(error).slice(0, 300);
    } catch {
      return "";
    }
  }
  return "";
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("Aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function makeSignal(parent: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return parent ? combineSignals(parent, timeout) : timeout;
}

export async function runMonidTool(
  toolName: string,
  args: Record<string, unknown>,
  apiKey: string,
  options: { signal?: AbortSignal; fetchFn?: typeof fetch; pollIntervalMs?: number } = {},
): Promise<string> {
  const token = apiKey.trim();
  if (!token) {
    return JSON.stringify({
      ok: false,
      error:
        "Monid API key is not configured or Monid is disabled. Save a Monid API key and enable Monid in Settings -> Service keys.",
    });
  }
  const fetchFn = options.fetchFn ?? fetch;
  const pollIntervalMs = options.pollIntervalMs ?? 1_000;
  const authHeaders = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
    "User-Agent": USER_AGENT,
  };

  if (toolName === MONID_DISCOVER_TOOL_NAME) {
    const q = typeof args.q === "string" ? args.q.trim() : "";
    if (!q) {
      return JSON.stringify({
        ok: false,
        error: "q is required (e.g. 'free reddit search', 'tiktok transcript', 'youtube search').",
      });
    }
    const limit =
      typeof args.limit === "number" ? Math.min(Math.max(Math.trunc(args.limit), 1), 25) : 10;
    const body: Record<string, unknown> = { q: q.slice(0, 1_000), limit };
    if (typeof args.category === "string" && args.category.trim()) {
      body.category = args.category.trim().toLowerCase().slice(0, 60);
    }
    if (typeof args.readonly === "boolean") {
      body.readonly = args.readonly;
    }
    if (typeof args.minScore === "number" && Number.isFinite(args.minScore)) {
      body.minScore = Math.min(Math.max(args.minScore, 0), 2);
    }

    try {
      const res = await fetchFn(`${MONID_API_BASE}/discover/endpoints`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: makeSignal(options.signal, 20_000),
      });
      const payload = (await res.json().catch(() => null)) as unknown;
      if (!res.ok) {
        const err = monidErrorSchema.safeParse(payload);
        return JSON.stringify({
          ok: false,
          status: res.status,
          error:
            (err.success && (err.data.message || err.data.errorCode || err.data.code)) ||
            res.statusText,
        });
      }
      return truncateJsonPayload({ ok: true, ...(payload as Record<string, unknown>) });
    } catch (error) {
      return JSON.stringify({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (toolName === MONID_INSPECT_TOOL_NAME) {
    const provider = normalizeMonidProvider(typeof args.provider === "string" ? args.provider : "");
    const endpoint = normalizeMonidEndpoint(typeof args.endpoint === "string" ? args.endpoint : "");
    if (!provider || !endpoint) {
      return JSON.stringify({
        ok: false,
        error: "Both provider (e.g. 'sft') and endpoint (e.g. '/free/reddit/search') are required.",
      });
    }
    try {
      const res = await fetchFn(`${MONID_API_BASE}/inspect`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ provider, endpoint }),
        signal: makeSignal(options.signal, 20_000),
      });
      const payload = (await res.json().catch(() => null)) as unknown;
      if (!res.ok) {
        const err = monidErrorSchema.safeParse(payload);
        return JSON.stringify({
          ok: false,
          provider,
          endpoint,
          status: res.status,
          error:
            (err.success && (err.data.message || err.data.errorCode || err.data.code)) ||
            res.statusText,
        });
      }
      return truncateJsonPayload({ ok: true, ...(payload as Record<string, unknown>) });
    } catch (error) {
      return JSON.stringify({
        ok: false,
        provider,
        endpoint,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (toolName === MONID_RUN_TOOL_NAME) {
    const provider = normalizeMonidProvider(typeof args.provider === "string" ? args.provider : "");
    const endpoint = normalizeMonidEndpoint(typeof args.endpoint === "string" ? args.endpoint : "");
    if (!provider || !endpoint) {
      return JSON.stringify({
        ok: false,
        error: "Both provider (e.g. 'sft') and endpoint (e.g. '/free/reddit/search') are required.",
      });
    }
    const input = normalizeMonidRunInput(args.input);
    const timeoutSecs =
      typeof args.timeoutSecs === "number" && Number.isFinite(args.timeoutSecs)
        ? Math.min(Math.max(Math.trunc(args.timeoutSecs), 5), 180)
        : 60;
    const isFreeEndpoint = endpoint.startsWith("/free/");
    let maxCost: number | undefined;
    if (typeof args.maxCost === "number" && Number.isFinite(args.maxCost) && args.maxCost >= 0) {
      maxCost = Math.round(args.maxCost * 1_000_000) / 1_000_000;
    } else if (isFreeEndpoint) {
      // Guarantee /free/* endpoints cannot accidentally incur paid charges.
      maxCost = 0;
    }

    const reqBody: Record<string, unknown> = { provider, endpoint, input };
    if (maxCost !== undefined) reqBody.maxCost = maxCost;

    const signal = makeSignal(options.signal, timeoutSecs * 1_000);
    try {
      const response = await fetchFn(`${MONID_API_BASE}/run`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify(reqBody),
        signal,
      });
      const rawBody = (await response.json().catch(() => undefined)) as unknown;
      const parsedRun = monidRunSchema.safeParse(rawBody);
      if (!parsedRun.success) {
        const err = monidErrorSchema.safeParse(rawBody);
        const code = err.success ? err.data.errorCode || err.data.code : undefined;
        const msg = err.success ? err.data.message : undefined;
        return JSON.stringify({
          ok: false,
          provider,
          endpoint,
          status: response.status,
          ...(code ? { errorCode: code } : {}),
          error: msg || `Monid request failed with HTTP ${response.status}`,
        });
      }

      let run: MonidRun = parsedRun.data;
      while (!TERMINAL_RUN_STATUSES.has(run.status)) {
        if (!run.runId) {
          return JSON.stringify({
            ok: false,
            provider,
            endpoint,
            error: "Monid accepted the run asynchronously without a runId.",
          });
        }
        await sleep(pollIntervalMs, signal);
        const pollRes = await fetchFn(`${MONID_API_BASE}/runs/${encodeURIComponent(run.runId)}`, {
          method: "GET",
          headers: authHeaders,
          signal,
        });
        const pollBody = (await pollRes.json().catch(() => undefined)) as unknown;
        const pollParsed = monidRunSchema.safeParse(pollBody);
        if (!pollParsed.success) {
          return JSON.stringify({
            ok: false,
            provider,
            endpoint,
            runId: run.runId,
            status: pollRes.status,
            error: `Monid poll failed with HTTP ${pollRes.status}`,
          });
        }
        run = pollParsed.data;
      }

      if (run.status !== "COMPLETED") {
        return JSON.stringify({
          ok: false,
          provider,
          endpoint,
          runId: run.runId,
          runStatus: run.status,
          error: run.reason || `Monid run ended with status ${run.status}`,
        });
      }

      const providerStatus = run.providerResponse?.httpStatus;
      if (providerStatus !== undefined && providerStatus >= 400) {
        const detail = formatProviderError(run.providerResponse?.error);
        return JSON.stringify({
          ok: false,
          provider,
          endpoint,
          runId: run.runId,
          providerHttpStatus: providerStatus,
          error: detail || `Upstream provider failed with HTTP ${providerStatus}`,
        });
      }

      return truncateJsonPayload({
        ok: true,
        provider,
        endpoint,
        ...(run.runId ? { runId: run.runId } : {}),
        ...(run.cost !== undefined ? { cost: run.cost } : {}),
        output: run.output ?? null,
      });
    } catch (error) {
      return JSON.stringify({
        ok: false,
        provider,
        endpoint,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (toolName === MONID_BALANCE_TOOL_NAME) {
    try {
      const res = await fetchFn(`${MONID_API_BASE}/wallet/balance`, {
        method: "GET",
        headers: authHeaders,
        signal: makeSignal(options.signal, 15_000),
      });
      const payload = (await res.json().catch(() => null)) as unknown;
      if (!res.ok) {
        const err = monidErrorSchema.safeParse(payload);
        return JSON.stringify({
          ok: false,
          status: res.status,
          error:
            (err.success && (err.data.message || err.data.errorCode || err.data.code)) ||
            res.statusText,
        });
      }
      return truncateJsonPayload({ ok: true, ...(payload as Record<string, unknown>) });
    } catch (error) {
      return JSON.stringify({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return JSON.stringify({ ok: false, error: `Unknown Monid tool: ${toolName}` });
}

export function buildMonidTools(): ConnectorTool[] {
  return [
    {
      name: MONID_DISCOVER_TOOL_NAME,
      description:
        "Search Monid's catalog of 4,400+ data endpoints (including free $0 social endpoints for Reddit, TikTok, YouTube, Instagram, and LinkedIn under provider 'sft', plus X/Twitter, SEO, leads, scraping, finance, and more). Free to call.",
      inputSchema: {
        type: "object",
        properties: {
          q: {
            type: "string",
            description:
              "Natural-language search query (e.g. 'free reddit search', 'tiktok transcript', 'youtube search', 'twitter profile').",
          },
          category: {
            type: "string",
            description:
              "Optional category filter (e.g. 'sft' for free social endpoints, 'social-media', 'reddit', 'tiktok', 'youtube', 'twitter', 'instagram').",
          },
          limit: {
            type: "number",
            description: "Max endpoint cards to return (default 10, max 25).",
          },
          readonly: {
            type: "boolean",
            description: "If true, return only read-only endpoints.",
          },
        },
        required: ["q"],
      },
    },
    {
      name: MONID_INSPECT_TOOL_NAME,
      description:
        "Inspect a Monid endpoint's exact input schema (queryParams/body/pathParams), live price, and usage notes before running it. Free to call.",
      inputSchema: {
        type: "object",
        properties: {
          provider: {
            type: "string",
            description:
              "Provider slug (e.g. 'sft' for free social endpoints, 'litescrape', 'exa').",
          },
          endpoint: {
            type: "string",
            description:
              "Endpoint path (e.g. '/free/reddit/search', '/free/tiktok/search', '/free/youtube/transcript').",
          },
        },
        required: ["provider", "endpoint"],
      },
    },
    {
      name: MONID_RUN_TOOL_NAME,
      description:
        "Execute any Monid endpoint (automatically polls async runs). Free '/free/*' endpoints default to maxCost=0 ($0.00). Inspect unfamiliar endpoints first with monid_inspect.",
      inputSchema: {
        type: "object",
        properties: {
          provider: {
            type: "string",
            description:
              "Provider slug (e.g. 'sft' for free Reddit/TikTok/YouTube/Instagram/LinkedIn endpoints).",
          },
          endpoint: {
            type: "string",
            description:
              "Endpoint path (e.g. '/free/reddit/search', '/free/tiktok/search', '/free/youtube/search', '/free/youtube/transcript').",
          },
          input: {
            type: "object",
            description:
              "Input matching monid_inspect: pass { queryParams: {...} } for GET endpoints, { body: {...} } for POST endpoints, and/or { pathParams: {...} }.",
          },
          maxCost: {
            type: "number",
            description:
              "Optional max USD cost guard. Automatically defaults to 0 for '/free/*' endpoints so free calls cannot be billed.",
          },
          timeoutSecs: {
            type: "number",
            description: "Run timeout in seconds (default 60, max 180).",
          },
        },
        required: ["provider", "endpoint"],
      },
    },
    {
      name: MONID_BALANCE_TOOL_NAME,
      description: "Check the live Monid wallet balance (available balance and held funds).",
      inputSchema: {
        type: "object",
        properties: {},
      },
    },
  ];
}
