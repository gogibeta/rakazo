import type { ThreadSnapshot } from "@rakazo/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  noteThreadCached,
  PRELOADED_CHATS,
  prefetchThread,
  preloadTopChats,
  takeInflightThread,
} from "./preload-chats";
import type { ChatTarget } from "./query";
import { queryClient, spaceQueries } from "./query";
import type { RpcClient } from "./rpc";

function snap(target: ChatTarget): ThreadSnapshot {
  const id = "groupId" in target && target.groupId ? target.groupId : (target.botId ?? "bot");
  return {
    threadId: `thread-${id}`,
    botId: "botId" in target ? (target.botId ?? "bot-1") : "bot-1",
    groupId: "groupId" in target ? target.groupId : null,
    messages: [],
    olderCursor: null,
    headSeq: 1,
    activeRun: null,
  } as unknown as ThreadSnapshot;
}

describe("preload-chats", () => {
  beforeEach(() => {
    queryClient.clear();
  });

  it("shares an in-flight prefetch with takeInflightThread and populates the query cache", async () => {
    const queries = spaceQueries("user-1", "space-1");
    const target: ChatTarget = { botId: "bot-a" };
    let resolveFetch!: (value: ThreadSnapshot) => void;
    const get = vi.fn(
      () =>
        new Promise<ThreadSnapshot>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    const rpc = { threads: { get } } as unknown as RpcClient;

    const first = prefetchThread(queries, rpc, target);
    const queryKey = queries.threads.get.queryKey({ input: target });
    const joined = takeInflightThread(queryKey);
    expect(joined).toBeDefined();
    expect(get).toHaveBeenCalledTimes(1);

    const expected = snap(target);
    resolveFetch(expected);
    await expect(first).resolves.toEqual(expected);
    await expect(joined).resolves.toEqual(expected);
    expect(queryClient.getQueryData(queryKey)).toEqual(expected);
  });

  it("skips re-prefetching recently cached threads unless forced", async () => {
    const queries = spaceQueries("user-1", "space-1");
    const target: ChatTarget = { botId: "bot-fresh" };
    const queryKey = queries.threads.get.queryKey({ input: target });
    queryClient.setQueryData(queryKey, snap(target));
    noteThreadCached(queryKey);

    const get = vi.fn(async () => snap(target));
    const rpc = { threads: { get } } as unknown as RpcClient;

    await expect(prefetchThread(queries, rpc, target)).resolves.toBeUndefined();
    expect(get).not.toHaveBeenCalled();

    await expect(
      prefetchThread(queries, rpc, target, undefined, { force: true }),
    ).resolves.toBeDefined();
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("warms up to PRELOADED_CHATS uncached chats in sidebar order", async () => {
    const queries = spaceQueries("user-1", "space-1");
    const fetched: ChatTarget[] = [];
    const rpc = {
      threads: {
        get: vi.fn(async (target: ChatTarget) => {
          fetched.push(target);
          return snap(target);
        }),
      },
    } as unknown as RpcClient;

    queryClient.setQueryData(
      queries.threads.get.queryKey({ input: { botId: "bot-cached" } }),
      snap({ botId: "bot-cached" }),
    );

    const extraTargets = Array.from({ length: PRELOADED_CHATS }, (_, index) => ({
      botId: `bot-${index + 1}`,
    }));
    const completed = await preloadTopChats({
      queries,
      rpc,
      targets: [
        { botId: "bot-cached" },
        { botId: "bot-pinned" },
        { groupId: "group-pinned" },
        ...extraTargets,
      ],
      signal: new AbortController().signal,
    });

    expect(completed).toBe(true);
    expect(fetched).toEqual([
      { botId: "bot-pinned" },
      { groupId: "group-pinned" },
      ...extraTargets.slice(0, PRELOADED_CHATS - 2),
    ]);
    expect(fetched).toHaveLength(PRELOADED_CHATS);
  });
});
