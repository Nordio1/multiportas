import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";

const host = "multiportas.curitiba.br";
const origin = `https://${host}`;
const key = "ae32d1afe727a2330889c89942efbd8c";
const keyLocation = `${origin}/${key}.txt`;
const verificationAttempts = 12;
const verificationTimeoutMs = 8_000;
const submissionTimeoutMs = 15_000;
const retryDelayMs = 10_000;
const verificationBatchSize = 8;
const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

const [mode = "--sitemap", before, after] = process.argv.slice(2);
const commitSha = /^[a-f\d]{40}$/i;
if (mode !== "--sitemap" && (mode !== "--changed" || !commitSha.test(before ?? "") || !commitSha.test(after ?? ""))) {
  throw new Error("Use --sitemap or --changed <before SHA> <after SHA>.");
}

function sitemapPages(xml) {
  const pages = new Map();
  for (const [, address] of xml.matchAll(/<loc>\s*([^<]+)\s*<\/loc>/g)) {
    const url = new URL(address.trim());
    if (url.origin !== origin || url.search || url.hash) {
      throw new Error(`Non-canonical IndexNow URL in sitemap: ${url.href}`);
    }
    const path = decodeURIComponent(url.pathname.slice(1));
    const file = path === "" || path.endsWith("/") ? `${path}index.html` : path;
    pages.set(file, url.href);
  }
  if (!pages.size) throw new Error("IndexNow found no URLs in the sitemap.");
  return pages;
}

async function readPublished(url) {
  return fetch(url, { cache: "no-store", signal: AbortSignal.timeout(verificationTimeoutMs) });
}

async function verifyPages(pages) {
  const keyResponse = await readPublished(keyLocation);
  if (!keyResponse.ok || (await keyResponse.text()).trim() !== key) return false;
  for (let offset = 0; offset < pages.length; offset += verificationBatchSize) {
    const results = await Promise.all(pages.slice(offset, offset + verificationBatchSize).map(async ({ url, expected }) => {
      const response = await readPublished(url);
      if (!response.ok || response.url !== url || /\bnoindex\b/i.test(response.headers.get("x-robots-tag") ?? "")) return false;
      const html = await response.text();
      const canonical = html.match(/<link\s+rel="canonical"\s+href="([^"]+)"/i)?.[1];
      const noindex = /<meta\s+name="(?:robots|bingbot)"\s+content="[^"]*\bnoindex\b/i.test(html);
      // Cloudflare can remove its own email obfuscation control comments at the edge.
      const matchesRelease = expected === undefined || html === expected ||
        html === expected.replace(/<!--\/?email_off-->/g, "");
      return canonical === url && !noindex && matchesRelease;
    }));
    if (results.some((result) => !result)) return false;
  }
  return true;
}

let pages;
if (mode === "--changed") {
  const sitemap = sitemapPages(await readFile("sitemap.xml", "utf8"));
  const changes = execFileSync("git", ["diff", "--name-only", "-z", "--no-renames", "--diff-filter=AM", before, after], { encoding: "utf8" }).split("\0");
  const files = changes.filter((file) => sitemap.has(file));
  pages = await Promise.all(files.map(async (file) => ({
    url: sitemap.get(file),
    expected: (await readFile(file, "utf8")).replaceAll("\r\n", "\n"),
  })));
} else {
  const response = await readPublished(`${origin}/sitemap.xml`);
  if (!response.ok) throw new Error(`Could not read the public sitemap: HTTP ${response.status}.`);
  pages = Array.from(sitemapPages(await response.text()).values(), (url) => ({ url }));
}

if (pages.length === 0) {
  console.log("IndexNow skipped: no indexable sitemap page changed.");
  process.exit(0);
}
if (pages.length > 10_000) throw new Error("IndexNow permits up to 10,000 URLs per request.");

let verified = false;
for (let attempt = 1; attempt <= verificationAttempts; attempt += 1) {
  try {
    verified = await verifyPages(pages);
  } catch (error) {
    console.log(`IndexNow verification request failed: ${error.message}`);
  }
  if (verified) break;
  if (attempt < verificationAttempts) {
    console.log(`Waiting for the published pages and IndexNow key (${attempt}/${verificationAttempts}).`);
    await wait(retryDelayMs);
  }
}
if (!verified) throw new Error(`IndexNow could not confirm the published key and ${pages.length} indexable pages.`);

const response = await fetch("https://api.indexnow.org/indexnow", {
  method: "POST",
  headers: { "content-type": "application/json; charset=utf-8" },
  body: JSON.stringify({ host, key, keyLocation, urlList: pages.map(({ url }) => url) }),
  signal: AbortSignal.timeout(submissionTimeoutMs),
});
if (![200, 202].includes(response.status)) {
  const retryAfter = response.headers.get("retry-after");
  throw new Error(`IndexNow returned HTTP ${response.status}.${retryAfter ? ` Retry after ${retryAfter}.` : ""}`);
}
console.log(`IndexNow accepted ${pages.length} URL(s) with status ${response.status}.`);
