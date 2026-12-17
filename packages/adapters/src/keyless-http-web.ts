import { Readability } from "@mozilla/readability";
import type {
  AdapterContext,
  WebFetchRequest,
  WebFetchResult,
  WebProvider,
  WebSearchHit,
  WebSearchRequest,
} from "@rakazo/adapter-kit";
import { clampMaxChars, clampMaxResults, clampOffset, pageWindow } from "./web-limits.js";
import type { ResolveHostname } from "./web-ssrf.js";
import { fetchSafeWebText } from "./web-ssrf.js";

export {
  clampMaxChars,
  clampMaxResults,
  DEFAULT_WEB_FETCH_MAX_CHARS,
  DEFAULT_WEB_SEARCH_MAX_RESULTS,
  MAX_WEB_FETCH_MAX_CHARS,
  MAX_WEB_SEARCH_RESULTS,
  MIN_WEB_FETCH_MAX_CHARS,
} from "./web-limits.js";

const DEFAULT_SEARCH_ENDPOINT = "https://html.duckduckgo.com/html/";

export type KeylessHtmlSearchBackend = {
  id: string;
  endpoint: string;
  parse(html: string, maxResults: number): Promise<WebSearchHit[]>;
};

export type KeylessHttpWebOptions = {
  fetch?: typeof globalThis.fetch;
  resolveHostname?: ResolveHostname;
  searchBackend?: KeylessHtmlSearchBackend;
  searchTimeoutMs?: number;
  fetchTimeoutMs?: number;
  maxBufferBytes?: number;
  userAgent?: string;
  /** Route search and fetch through this proxy instead of the deployment's own connection. */
  proxyUrl?: string;
};

/** HTML search backend using DuckDuckGo’s public HTML form. One keyless option, not the interface. */
export const duckDuckGoHtmlSearchBackend: KeylessHtmlSearchBackend = {
  id: "duckduckgo-html",
  endpoint: DEFAULT_SEARCH_ENDPOINT,
  parse: parseDuckDuckGoResults,
};

/** No API key, no sandbox, no JS execution. */
export class KeylessHttpWebProvider implements WebProvider {
  private readonly fetchImpl?: typeof globalThis.fetch;
  private readonly resolveHostname?: ResolveHostname;
  private readonly searchBackend: KeylessHtmlSearchBackend;
  private readonly searchTimeoutMs: number;
  private readonly fetchTimeoutMs: number;
  private readonly maxBufferBytes: number;
  private readonly userAgent: string;
  private readonly proxyUrl?: string;

  constructor(options: KeylessHttpWebOptions = {}) {
    this.fetchImpl = options.fetch;
    this.resolveHostname = options.resolveHostname;
    this.proxyUrl = options.proxyUrl;
    this.searchBackend = options.searchBackend ?? duckDuckGoHtmlSearchBackend;
    this.searchTimeoutMs = options.searchTimeoutMs ?? 15_000;
    this.fetchTimeoutMs = options.fetchTimeoutMs ?? 15_000;
    this.maxBufferBytes = options.maxBufferBytes ?? 5 * 1024 * 1024;
    this.userAgent =
      options.userAgent ?? "Rakazo/0.1 (+https://github.com/elie222/rakazo; web tools)";
  }

  describe() {
    return {
      id: "keyless-http",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: {
        search: true,
        fetch: true,
        keyless: true,
        native: false,
        readability: true,
      },
    };
  }

  async search(request: WebSearchRequest, context: AdapterContext): Promise<WebSearchHit[]> {
    const query = request.query.trim();
    if (!query) throw new Error("query is required");
    const maxResults = clampMaxResults(request.maxResults);
    const searchUrl = new URL(this.searchBackend.endpoint);
    searchUrl.searchParams.set("q", query);
    const { body } = await fetchSafeWebText(searchUrl.href, {
      fetch: this.fetchImpl,
      resolveHostname: this.resolveHostname,
      timeoutMs: this.searchTimeoutMs,
      maxBytes: 1024 * 1024,
      userAgent: this.userAgent,
      signal: request.signal ?? context.signal,
      proxyUrl: this.proxyUrl,
    });
    return this.searchBackend.parse(body, maxResults);
  }

  async fetch(request: WebFetchRequest, context: AdapterContext): Promise<WebFetchResult> {
    const maxChars = clampMaxChars(request.maxChars);
    const offset = clampOffset(request.offset);
    const { url, body, contentType } = await fetchSafeWebText(request.url, {
      fetch: this.fetchImpl,
      resolveHostname: this.resolveHostname,
      timeoutMs: this.fetchTimeoutMs,
      maxBytes: this.maxBufferBytes,
      userAgent: this.userAgent,
      signal: request.signal ?? context.signal,
      proxyUrl: this.proxyUrl,
    });
    if (!body.trim()) throw new Error(`Failed to fetch content from ${url}`);
    const mediaType = contentType?.split(";", 1)[0]?.trim().toLowerCase();
    const extracted =
      mediaType === "text/plain" || mediaType === "text/markdown"
        ? { title: "Untitled", text: body }
        : await extractReadableText(body, url);
    return {
      url,
      title: extracted.title,
      ...pageWindow(extracted.text.slice(offset), maxChars, offset),
    };
  }
}

export async function parseDuckDuckGoResults(
  html: string,
  maxResults: number,
): Promise<WebSearchHit[]> {
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM(html, { url: DEFAULT_SEARCH_ENDPOINT });
  const document = dom.window.document;
  const results: WebSearchHit[] = [];

  for (const node of Array.from(document.querySelectorAll(".result"))) {
    const link = node.querySelector("a.result__a");
    if (!link) continue;
    const title = normalizeWhitespace(link.textContent ?? "");
    let url: string;
    try {
      url = unwrapDuckDuckGoUrl(link.getAttribute("href") ?? "");
      const parsed = new URL(url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
      url = parsed.href;
    } catch {
      continue;
    }
    const snippet = normalizeWhitespace(node.querySelector(".result__snippet")?.textContent ?? "");
    if (title && url) results.push({ title, url, snippet });
    if (results.length >= maxResults) break;
  }
  return results;
}

function unwrapDuckDuckGoUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl, DEFAULT_SEARCH_ENDPOINT);
    const target = parsed.searchParams.get("uddg");
    if (target) return target;
    return parsed.href;
  } catch {
    return rawUrl;
  }
}

const NATIVE_EXTRACT_TIMEOUT_MS = 2_500;

function nativeExtractEndpoint(): string | undefined {
  const explicit = process.env.RAKAZO_WEB_PROXY_EXTRACT_URL?.trim();
  if (explicit) return explicit;
  if (process.env.RAKAZO_WEB_PROXY_EXTRACT_ENABLED === "1") {
    return "http://web:5173/internal/extract-html";
  }
  return undefined;
}

async function extractViaNativeProxy(
  html: string,
  url: string | undefined,
  mode: "article" | "plain",
): Promise<{ title: string; text: string } | null> {
  const endpoint = nativeExtractEndpoint();
  if (!endpoint) return null;
  try {
    const response = await globalThis.fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ html, url, mode }),
      signal: AbortSignal.timeout(NATIVE_EXTRACT_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const data = (await response.json()) as { title?: unknown; text?: unknown };
    if (typeof data.text !== "string") return null;
    return {
      title: typeof data.title === "string" && data.title.trim() ? data.title.trim() : "Untitled",
      text: data.text,
    };
  } catch {
    return null;
  }
}

export async function extractReadableText(
  html: string,
  url: string,
): Promise<{ title: string; text: string }> {
  const native = await extractViaNativeProxy(html, url, "article");
  if (native?.text) return native;
  const readable = await extractWithReadability(html, url);
  if (readable) return readable;
  return stripHtmlFallback(html);
}

// Readability runs synchronously and slows sharply on element-heavy pages (tens of seconds past
// tens of thousands of elements), freezing the server. Bigger pages take the linear fallback.
const MAX_READABILITY_ELEMENTS = 10_000;

async function extractWithReadability(
  html: string,
  url: string,
): Promise<{ title: string; text: string } | null> {
  const { JSDOM } = await import("jsdom");
  try {
    const dom = new JSDOM(html, { url });
    const article = new Readability(dom.window.document, {
      maxElemsToParse: MAX_READABILITY_ELEMENTS,
      serializer: (node) => node as Element,
    }).parse();
    if (article?.content && article.textContent) {
      return {
        title: article.title?.trim() || "Untitled",
        text: articleText(article.content),
      };
    }
    return null;
  } catch {
    return null;
  }
}

const ARTICLE_BLOCKS =
  "p, div, section, article, h1, h2, h3, h4, h5, h6, ul, ol, dl, dt, dd, table, caption, pre, blockquote, figure, figcaption, hr";

/** Article text with blocks, list items and table rows on their own lines, and link addresses kept. */
function articleText(article: Element): string {
  for (const link of article.querySelectorAll("a[href]")) {
    const address = unseenLinkAddress(link);
    if (address && link.textContent?.trim()) link.append(` (${address})`);
  }
  for (const element of article.querySelectorAll("br")) element.replaceWith("\n");
  for (const block of article.querySelectorAll(ARTICLE_BLOCKS)) {
    block.before("\n");
    block.after("\n");
  }
  for (const item of article.querySelectorAll("li")) {
    const first = item.firstChild;
    if (first?.nodeName === "#text") first.textContent = (first.textContent ?? "").trimStart();
    item.before("\n- ");
  }
  for (const row of article.querySelectorAll("tr")) {
    if (row.querySelector("table, pre")) {
      for (const cell of row.children) cell.append("\n");
    } else {
      row.textContent = Array.from(row.children, (cell) =>
        normalizeWhitespace(cell.textContent ?? ""),
      ).join(" | ");
    }
    row.after("\n");
  }
  return normalizeArticleText(article.textContent ?? "");
}

function unseenLinkAddress(link: Element): string | undefined {
  const href = link.getAttribute("href")?.trim();
  return href && /^https?:\/\//i.test(href) && link.textContent?.trim() !== href ? href : undefined;
}

/** Visible text of an HTML document: entities decoded, scripts and styles dropped, blocks on lines. */
export async function htmlToPlainText(html: string): Promise<string> {
  const native = await extractViaNativeProxy(html, undefined, "plain");
  if (native) return native.text;
  const { JSDOM } = await import("jsdom");
  // JSDOM runs no scripts and loads nothing unless asked to.
  const { document } = new JSDOM(html).window;
  for (const element of document.querySelectorAll("head, script, style, template")) {
    element.remove();
  }
  for (const element of document.querySelectorAll("br")) element.replaceWith("\n");
  for (const element of document.querySelectorAll("p, div, li, tr, h1, h2, h3, h4, h5, h6")) {
    element.append("\n");
  }
  return normalizeArticleText(document.body?.textContent ?? "");
}

// These scans give the same result as the obvious regexes (/<title[^>]*>([\s\S]*?)<\/title>/i,
// /<script[^>]*>[\s\S]*?<\/script>/gi, /<[^>]+>/g), which backtrack quadratically on unclosed tags.
function stripHtmlFallback(html: string): { title: string; text: string } {
  const titleOpen = forwardSearch(html, "<title")(0);
  const titleEnd = titleOpen === -1 ? -1 : html.indexOf(">", titleOpen);
  const titleClose = titleEnd === -1 ? -1 : forwardSearch(html, "</title>")(titleEnd + 1);
  const title = titleClose === -1 ? "" : html.slice(titleEnd + 1, titleClose);
  return {
    title: normalizeWhitespace(title) || "Untitled",
    text: normalizeArticleText(stripTags(removeElements(removeElements(html, "script"), "style"))),
  };
}

/** Finds a case-insensitive literal at or after `from`; calls must not move backwards. */
function forwardSearch(text: string, literal: string): (from: number) => number {
  const pattern = new RegExp(literal, "gi");
  let found = -2;
  return (from) => {
    if (found === -1 || found >= from) return found;
    pattern.lastIndex = from;
    found = pattern.exec(text)?.index ?? -1;
    return found;
  };
}

function removeElements(html: string, name: string): string {
  const open = forwardSearch(html, `<${name}`);
  const end = forwardSearch(html, ">");
  const close = forwardSearch(html, `</${name}>`);
  let kept = "";
  let position = 0;
  for (;;) {
    const start = open(position);
    const startEnd = start === -1 ? -1 : end(start);
    const finish = startEnd === -1 ? -1 : close(startEnd + 1);
    // A later opener cannot find a closer this one missed.
    if (finish === -1) break;
    kept += html.slice(position, start);
    position = finish + name.length + 3;
  }
  return kept + html.slice(position);
}

function stripTags(html: string): string {
  let text = "";
  let position = 0;
  for (;;) {
    const start = html.indexOf("<", position);
    const end = start === -1 ? -1 : html.indexOf(">", start + 1);
    if (end === -1) break;
    // "<>" is text, not an empty tag.
    text += end === start + 1 ? html.slice(position, end) : `${html.slice(position, start)} `;
    position = end === start + 1 ? end : end + 1;
  }
  return text + html.slice(position);
}

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function normalizeArticleText(text: string): string {
  // Collapse runs before trimming line ends: /[ \t]+\n/ rescans long runs quadratically.
  return text
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
