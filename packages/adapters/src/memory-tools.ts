import type { ConnectorTool } from "@rakazo/adapter-kit";
import { BOT_MEMORY_MAX_BYTES } from "@rakazo/contracts";
import { withoutSavedDate } from "./memory-expiry.js";
import { byteLength, truncateUtf8 } from "./utf8.js";

const SEMANTIC_MEMORY_TOOL_NAMES = new Set(["recall_memory", "save_memory", "forget_memory"]);

/** `forget_memory` is offered only when the provider implements its optional forget verb. */
export function selectMemoryTools(
  tools: ConnectorTool[],
  semanticMemoryConfigured: boolean,
  semanticMemoryForgets: boolean,
): ConnectorTool[] {
  return semanticMemoryConfigured
    ? tools.filter((tool) => semanticMemoryForgets || tool.name !== "forget_memory")
    : tools.filter((tool) => !SEMANTIC_MEMORY_TOOL_NAMES.has(tool.name));
}

export function appendMemoryFact(existing: string, fact: string): string {
  const current = existing.trimEnd().replace(/\r\n/g, "\n");
  const next = fact.trim();
  const comparableFact = next.replace(/\r\n/g, "\n");
  // The same fact saved on another day is still a duplicate.
  const unstamped = withoutSavedDate(next);
  if (
    !next ||
    `\n${current}\n`.includes(`\n${comparableFact}\n`) ||
    (!next.includes("\n") &&
      current.split("\n").some((line) => withoutSavedDate(line.trim()) === unstamped))
  )
    return existing;
  return existing ? `${existing}${existing.endsWith("\n") ? "" : "\n"}${next}\n` : `${next}\n`;
}

export type MemoryEdit = { content: string } | { error: string; entries: string[] };

/**
 * Adds a fact, or with `oldText` replaces (or, given an empty fact, removes) the
 * lines holding its one match. A save that would grow the document past the cap
 * is refused with the entries, so the bot consolidates instead of losing notes.
 */
export function editMemory(
  existing: string,
  fact: string,
  oldText = "",
  maxBytes = BOT_MEMORY_MAX_BYTES,
): MemoryEdit {
  const target = oldText.trim().replace(/\r\n/g, "\n");
  let content = existing;
  if (!target) {
    content = appendMemoryFact(existing, fact);
  } else {
    const current = existing.replace(/\r\n/g, "\n");
    // An entry is the line or lines a match touches, so repeats within one line count once.
    const starts = new Set<number>();
    for (let at = current.indexOf(target); at !== -1; at = current.indexOf(target, at + 1))
      starts.add(current.lastIndexOf("\n", at - 1) + 1);
    if (starts.size !== 1) {
      const firstLine = target.split("\n")[0]!;
      return {
        error:
          starts.size === 0
            ? "No entry contains old_text. Copy it exactly from one of these entries."
            : "old_text matches more than one entry. Quote more of the one to change.",
        entries: entriesOf(current).filter((line) => starts.size === 0 || line.includes(firstLine)),
      };
    }
    const index = current.indexOf(target);
    const start = [...starts][0]!;
    const lineEnd = current.indexOf("\n", index + target.length);
    const end = lineEnd === -1 ? current.length : lineEnd;
    const next = fact.trim().replace(/\r\n/g, "\n");
    content = next
      ? `${current.slice(0, start)}${next}${current.slice(end)}`
      : `${current.slice(0, start)}${current.slice(lineEnd === -1 ? end : end + 1)}`;
  }
  const bytes = byteLength(content);
  if (bytes > maxBytes && bytes > byteLength(existing)) {
    return {
      error: `Memory is full (${maxBytes} bytes). Make room by merging, shortening or removing entries with old_text, then save again.`,
      entries: entriesOf(existing),
    };
  }
  return { content };
}

function entriesOf(content: string): string[] {
  return content
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((line) => line.trim());
}

export const ARCHIVE_SCOPE_LABELS = {
  member: "Private archive with this member",
  bot: "Your archive",
  user: "Shared archive",
} as const;
export const ARCHIVE_INACTIVE_NOTE = "These entries are archived/ended and no longer active.";
export const ARCHIVE_EMPTY_NOTE = "The memory archive is empty.";
export const ARCHIVE_NO_MATCH_NOTE =
  "No archived entries matched that query. Call read_memory_archive without a query to read the archive.";
export const ARCHIVE_TRUNCATED_NOTE = `${ARCHIVE_INACTIVE_NOTE} Results were truncated; pass a query to narrow them.`;
export const ARCHIVE_NARROW_TRUNCATED_NOTE = `${ARCHIVE_INACTIVE_NOTE} Results were truncated; pass a narrower query.`;

const MEMORY_ARCHIVE_MAX_BYTES = 8_000;
const MARKDOWN_HEADING = /^#{1,6}\s/;
const CJK_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

export type MemoryArchiveDocument = {
  scope: "member" | "bot" | "user";
  content: string;
};

function archiveQueryTokens(query: string): string[] {
  const tokens: string[] = [];
  const runs =
    query
      .toLowerCase()
      .match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+|[\p{L}\p{N}]+/gu) ?? [];
  for (const run of runs) {
    if (CJK_CHAR.test(run) && run.length > 1) {
      for (let i = 0; i < run.length - 1; i += 1) tokens.push(run.slice(i, i + 2));
    } else {
      tokens.push(run);
    }
  }
  return [...new Set(tokens)];
}

/**
 * Formats archived memory entries for read_memory_archive, optionally filtered by keywords.
 * Archived entries are kept out of the prompt so they are never mistaken for active rules.
 */
export function readMemoryArchiveEntries(
  archives: readonly MemoryArchiveDocument[],
  query?: string,
  maxBytes = MEMORY_ARCHIVE_MAX_BYTES,
): { content: string; truncated?: boolean; note: string } {
  const nonEmpty = archives
    .map((doc) => ({ scope: doc.scope, content: doc.content.trim() }))
    .filter((doc) => doc.content.length > 0);
  if (!nonEmpty.length) {
    return { content: "", note: ARCHIVE_EMPTY_NOTE };
  }
  const tokens = archiveQueryTokens(query ?? "");
  if (!tokens.length) {
    const full = nonEmpty
      .map((doc) => `## ${ARCHIVE_SCOPE_LABELS[doc.scope]}\n${doc.content}`)
      .join("\n\n");
    const clipped = truncateUtf8(full, maxBytes, "start");
    return clipped === full
      ? { content: full, note: ARCHIVE_INACTIVE_NOTE }
      : { content: clipped, truncated: true, note: ARCHIVE_TRUNCATED_NOTE };
  }
  const scored: Array<{
    scope: MemoryArchiveDocument["scope"];
    heading: string;
    entry: string;
    score: number;
  }> = [];
  for (const doc of nonEmpty) {
    let heading = "";
    for (const rawLine of doc.content.replace(/\r\n/g, "\n").split("\n")) {
      const line = rawLine.trim();
      if (!line) {
        heading = "";
        continue;
      }
      if (MARKDOWN_HEADING.test(line)) {
        heading = line;
        continue;
      }
      const haystack = `${heading}\n${line}`.toLowerCase();
      const score = tokens.filter((token) => haystack.includes(token)).length;
      if (score > 0) scored.push({ scope: doc.scope, heading, entry: line, score });
    }
  }
  if (!scored.length) {
    return { content: "", note: ARCHIVE_NO_MATCH_NOTE };
  }
  const exact = scored.filter((item) => item.score === tokens.length);
  const chosen = exact.length ? exact : scored.sort((a, b) => b.score - a.score);
  const grouped = new Map<MemoryArchiveDocument["scope"], Map<string, string[]>>();
  for (const item of chosen) {
    const sections = grouped.get(item.scope) ?? new Map<string, string[]>();
    const list = sections.get(item.heading) ?? [];
    list.push(item.entry);
    sections.set(item.heading, list);
    grouped.set(item.scope, sections);
  }
  const full = [...grouped.entries()]
    .map(([scope, sections]) => {
      const body = [...sections.entries()]
        .map(([heading, entries]) =>
          heading ? `${heading}\n${entries.join("\n")}` : entries.join("\n"),
        )
        .join("\n\n");
      return `## ${ARCHIVE_SCOPE_LABELS[scope]}\n${body}`;
    })
    .join("\n\n");
  const clipped = truncateUtf8(full, maxBytes, "start");
  return clipped === full
    ? { content: full, note: ARCHIVE_INACTIVE_NOTE }
    : { content: clipped, truncated: true, note: ARCHIVE_NARROW_TRUNCATED_NOTE };
}
