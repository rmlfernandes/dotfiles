// Web tools: web_search (Brave Search API) and web_fetch (read a URL as text)
// No dependencies; web_search needs BRAVE_API_KEY in the environment
import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

const MAX_CHARS = 40_000; // cap fetched text so one page can't flood the context
const TIMEOUT_MS = 15_000;

// Abort on the caller's signal or after TIMEOUT_MS, whichever comes first
function withTimeout(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function text(value: string) {
  return { content: [{ type: "text" as const, text: value }], details: {} };
}

function decodeEntities(s: string): string {
  return s
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, "&");
}

function htmlToText(html: string): string {
  // Prefer the page's main content when it marks it, to skip menus and sidebars
  const main = html.match(/<(main|article)[\s\S]*<\/\1>/i);
  if (main) html = main[0];

  return decodeEntities(
    html
      .replace(/<(script|style|noscript|svg|head|nav|footer)[\s\S]*?<\/\1>/gi, "")
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/<(br|\/p|\/div|\/li|\/tr|\/h[1-6]|\/pre|\/blockquote)[^>]*>/gi, "\n")
      .replace(/<li[^>]*>/gi, "- ")
      .replace(/<[^>]+>/g, ""),
  )
    .replace(/[ \t]+/g, " ")
    .replace(/^\s*-?\s*$/gm, "") // drop empty list items left over from icon menus
    .replace(/\n\s*\n\s*\n+/g, "\n\n")
    .trim();
}

const webSearch = defineTool({
  name: "web_search",
  label: "Web search",
  description:
    "Search the web with Brave Search. Returns titles, URLs and snippets. Use web_fetch to read a result.",
  parameters: Type.Object({
    query: Type.String({ description: "Search query" }),
    count: Type.Optional(Type.Number({ description: "Number of results (1-20, default 8)" })),
  }),
  async execute(_id, params, signal) {
    const key = process.env.BRAVE_API_KEY;
    if (!key) return text("web_search is not available: BRAVE_API_KEY is not set.");

    const count = Math.min(Math.max(params.count ?? 8, 1), 20);
    const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(params.query)}&count=${count}`;
    const res = await fetch(url, {
      headers: { Accept: "application/json", "X-Subscription-Token": key },
      signal: withTimeout(signal),
    });
    if (!res.ok) return text(`Brave Search error: HTTP ${res.status} ${await res.text()}`);

    const data = (await res.json()) as { web?: { results?: { title: string; url: string; description?: string }[] } };
    const results = data.web?.results ?? [];
    if (results.length === 0) return text(`No results for: ${params.query}`);

    return text(
      results
        .map((r, i) => `${i + 1}. ${htmlToText(r.title)}\n   ${r.url}\n   ${htmlToText(r.description ?? "")}`)
        .join("\n\n"),
    );
  },
});

const webFetch = defineTool({
  name: "web_fetch",
  label: "Web fetch",
  description: `Fetch a URL and return its content as plain text (HTML is stripped). Output is capped at ${MAX_CHARS} characters.`,
  parameters: Type.Object({
    url: Type.String({ description: "http(s) URL to fetch" }),
  }),
  async execute(_id, params, signal) {
    if (!/^https?:\/\//i.test(params.url)) return text("Only http(s) URLs are supported.");

    const res = await fetch(params.url, {
      headers: { "User-Agent": "pi-web-fetch", Accept: "text/html, text/plain, text/markdown, application/json" },
      redirect: "follow",
      signal: withTimeout(signal),
    });
    if (!res.ok) return text(`HTTP ${res.status} fetching ${params.url}`);

    const type = res.headers.get("content-type") ?? "";
    if (!/text\/|json|xml/.test(type)) return text(`Unsupported content type: ${type || "unknown"}`);

    const body = await res.text();
    let out = type.includes("html") ? htmlToText(body) : body;
    if (out.length > MAX_CHARS) out = `${out.slice(0, MAX_CHARS)}\n\n[truncated at ${MAX_CHARS} characters]`;
    return text(`${res.url}\n\n${out}`);
  },
});

export default function (pi: ExtensionAPI) {
  pi.registerTool(webSearch);
  pi.registerTool(webFetch);
}
