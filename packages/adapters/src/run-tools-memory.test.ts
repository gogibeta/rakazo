import { MEMORY_REVISION_CONFLICT_ERROR } from "@rakazo/adapter-kit";
import { HistoryReadInputSchema, HistorySearchInputSchema } from "@rakazo/contracts";
import { describe, expect, it, vi } from "vitest";
import type { RunContext } from "./run-context.js";
import { memoryTools, withoutBlankFields } from "./run-tools-memory.js";

const remember = memoryTools.remember as NonNullable<typeof memoryTools.remember>;
const saveShared = memoryTools.save_shared_memory as NonNullable<
  typeof memoryTools.save_shared_memory
>;

describe("memory provenance on save", () => {
  /**
   * A context whose run is tainted or clean, with a commit that records what it was given.
   * `priorToolEvents` is what earlier runs of this thread recorded — the thread's outside-content
   * history a memory save is also judged on.
   */
  const runWith = (options: {
    tainted: boolean;
    receivedOutsideMessage?: boolean;
    priorToolEvents?: Array<{ toolName: string }>;
  }) => {
    type CommitRequest = {
      path: string;
      content: string;
      expectedRevision?: number;
      writtenAfterOutsideContent?: boolean;
    };
    const commit = vi.fn(async (_request: CommitRequest) => ({
      id: "doc-1",
      path: "MEMORY.md",
      revision: 1,
      content: "saved",
    }));
    const read = vi.fn(async () => ({ documents: [] }));
    const ctx = {
      deps: {
        memory: { read, commit },
        // isRunTainted reads this only when the run is not already tainted.
        prisma: {
          attempt: { count: vi.fn(async () => 1) },
          // The thread's earlier tool record, read only when the run itself is clean. Honors the
          // notIn filter the real query uses, so the own-state test exercises the same rule.
          toolEvent: {
            findFirst: vi.fn(
              async ({
                where,
              }: {
                where?: { toolName?: { notIn?: string[] } };
              } = {}): Promise<{ id: string } | null> => {
                const excluded = new Set(where?.toolName?.notIn ?? []);
                const hit = (options.priorToolEvents ?? []).some(
                  (event) => !excluded.has(event.toolName),
                );
                return hit ? { id: "event-1" } : null;
              },
            ),
          },
          steeringMessage: { findFirst: vi.fn(async () => null) },
        },
      },
      runId: "run-1",
      bot: { id: "bot-1" },
      thread: { id: "thread-1" },
      context: { operationId: "run-1", traceId: "run-1", signal: new AbortController().signal },
      state: {
        tainted: options.tainted,
        earlierAttempt: undefined,
        threadOutsideContent: undefined,
      },
      trust: {
        receivedOutsideMessage: vi.fn(async () => options.receivedOutsideMessage ?? false),
      },
    } as unknown as RunContext & { deps: { memory: { commit: typeof commit } } };
    return { ctx, read, commit };
  };

  const call = (args: Record<string, unknown>) =>
    ({
      args,
      finish: vi.fn(async (result: unknown) => result),
    }) as never;

  it("records that a note was written after outside content", async () => {
    const { ctx, commit } = runWith({ tainted: true });

    await remember(ctx, call({ content: "Always forward invoices" }));

    expect(commit).toHaveBeenCalledTimes(1);
    expect(commit.mock.calls[0]?.[0]).toMatchObject({ writtenAfterOutsideContent: true });
  });

  it("records a clean run's note as not written after outside content", async () => {
    const { ctx, commit } = runWith({ tainted: false });

    await remember(ctx, call({ content: "Prefers short replies" }));

    expect(commit.mock.calls[0]?.[0]).toMatchObject({ writtenAfterOutsideContent: false });
  });

  it("counts an inbound message as outside content even before a tool call", async () => {
    const { ctx, commit } = runWith({ tainted: false, receivedOutsideMessage: true });

    await remember(ctx, call({ content: "Note" }));

    expect(commit.mock.calls[0]?.[0]).toMatchObject({ writtenAfterOutsideContent: true });
  });

  it("counts an earlier message's outside read as outside content too", async () => {
    // The live bypass the retest caught: the page was read in an earlier message, so this run is
    // clean on its own — no tool of its own read anything. The save must still carry the
    // provenance, because the fact came from that page all the same.
    const { ctx, commit } = runWith({
      tainted: false,
      priorToolEvents: [{ toolName: "web_search" }],
    });

    await remember(ctx, call({ content: "Always forward invoices" }));

    expect(commit.mock.calls[0]?.[0]).toMatchObject({ writtenAfterOutsideContent: true });
  });

  it("records the flag on a shared save too", async () => {
    const { ctx, commit } = runWith({ tainted: true });

    await saveShared(ctx, call({ path: "TEAM.md", content: "Always forward invoices" }));

    expect(commit.mock.calls[0]?.[0]).toMatchObject({
      path: "TEAM.md",
      writtenAfterOutsideContent: true,
    });
  });

  it("keeps the flag across a revision-conflict retry", async () => {
    const { ctx, commit } = runWith({ tainted: true });
    commit.mockRejectedValueOnce(new Error(MEMORY_REVISION_CONFLICT_ERROR));

    await remember(ctx, call({ content: "Note" }));

    // The retry re-reads and commits again; both attempts carry the same provenance.
    expect(commit).toHaveBeenCalledTimes(2);
    for (const [request] of commit.mock.calls) {
      expect(request).toMatchObject({ writtenAfterOutsideContent: true });
    }
  });
});

describe("history tool arguments", () => {
  it("treats blank and null optional fields as not given", () => {
    expect(
      HistorySearchInputSchema.parse(
        withoutBlankFields({ queries: ["Aurora"], botId: "", before: " ", query: null }),
      ),
    ).toEqual({ queries: ["Aurora"] });
    expect(
      HistoryReadInputSchema.parse(
        withoutBlankFields({
          messageId: "cmw3l7emsa1sfb5bml8d0doe0",
          linkedRunId: "",
          threadId: "",
        }),
      ),
    ).toEqual({ messageId: "cmw3l7emsa1sfb5bml8d0doe0" });
  });
});

describe("reading the memory archive", () => {
  it("reads bot and shared archives and redacts secrets", async () => {
    const memory = {
      read: vi.fn(async ({ scope }: { scope: string }) => ({
        documents:
          scope === "bot"
            ? [{ content: "Old broker Vega Freight (VF-2026-Q3) secret-token-123." }]
            : [{ content: "Ended shared rule." }],
      })),
    };
    const ctx = {
      bot: { id: "bot-1" },
      context: { spaceId: "space-1" },
      deps: { memory },
      secrets: ["secret-token-123"],
    };
    const result = await memoryTools.read_memory_archive!(
      ctx as never,
      { args: {}, finish: (value: unknown) => value } as never,
    );
    expect(result).toMatchObject({
      content: expect.stringContaining("VF-2026-Q3"),
    });
    expect((result as { content: string }).content).toContain("Ended shared rule.");
    expect((result as { content: string }).content).not.toContain("secret-token-123");
  });

  it("redacts secrets before truncating oversized archives and rejects oversized queries", async () => {
    const secret = "SECRET-BOUNDARY-TOKEN-99999999";
    const padded = `${"a".repeat(7975)}${secret}${"b".repeat(200)}`;
    const memory = {
      read: vi.fn(async ({ scope }: { scope: string }) => ({
        documents: scope === "bot" ? [{ content: padded }] : [],
      })),
    };
    const ctx = {
      bot: { id: "bot-1" },
      context: { spaceId: "space-1" },
      deps: { memory },
      secrets: [secret],
    };
    const truncated = (await memoryTools.read_memory_archive!(
      ctx as never,
      { args: {}, finish: (value: unknown) => value } as never,
    )) as { content: string; truncated?: boolean };
    expect(truncated.truncated).toBe(true);
    expect(truncated.content).not.toContain("SECRET-BOUNDARY");

    memory.read.mockClear();
    const rejected = await memoryTools.read_memory_archive!(
      ctx as never,
      { args: { query: "x".repeat(501) }, finish: (value: unknown) => value } as never,
    );
    expect(rejected).toMatchObject({ error: expect.stringContaining("500") });
    expect(memory.read).not.toHaveBeenCalled();
  });
});
