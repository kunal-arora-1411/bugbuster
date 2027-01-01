import { readFile } from "node:fs/promises";
import path from "node:path";

// The live demo: the real dashboard (packages/dashboard), answered by src/demo/browser-backend.js in
// the visitor's browser. Put together once, at build time, so it always shows this release's
// dashboard and the server only ever sends a finished page.
export const dynamic = "force-static";

const repository = "https://github.com/kunal-arora-1411/BugBuster";
const title = "BugBuster live demo";
const description = "50,000 errors in one issue, and a failing checkout traced to its cause. Runs in your browser.";

const head = `<meta name="description" content="${description}">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${description}">
<meta property="og:image" content="https://bugbuster.app/opengraph-image.png">
<meta name="twitter:card" content="summary_large_image">
<link rel="icon" href="/icon.png">
<link rel="canonical" href="https://bugbuster.app/demo">
<style>
  .demo-bar { position: fixed; right: 16px; bottom: 16px; z-index: 3; display: flex; align-items: center; gap: 4px 16px; max-width: calc(100vw - 24px); padding: 10px 16px; border-radius: 10px; background: #14181a; color: #fff; font-size: 13px; line-height: 1.4; box-shadow: 0 4px 20px rgb(0 0 0 / .28); }
  .demo-bar a { color: #8fd6e6; font-weight: 500; white-space: nowrap; }
  body { padding-bottom: 72px; }
  @media (max-width: 700px) { .demo-bar { right: 12px; bottom: 12px; width: calc(100vw - 24px); flex-wrap: wrap; } body { padding-bottom: 104px; } }
</style>`;

const bar = `<aside class="demo-bar" aria-label="About this demo">
  <span><strong>Live demo</strong> with sample data. Nothing leaves your browser.</span>
  <a href="${repository}#quickstart">Run it yourself</a>
  <a href="${repository}">GitHub</a>
</aside>`;

/** Replaces the one place `find` occurs, or fails the build: the dashboard has changed shape. */
function replaceOnce(html: string, find: string, replacement: string): string {
  const parts = html.split(find);
  if (parts.length !== 2) throw new Error(`Live demo: expected one "${find}" in the dashboard, found ${parts.length - 1}`);
  return parts.join(replacement);
}

export async function GET() {
  const read = (...file: string[]) => readFile(path.join(process.cwd(), ...file), "utf8");
  const [dashboard, backend, sample] = await Promise.all([
    read("..", "packages", "dashboard", "src", "index.html"),
    read("src", "demo", "browser-backend.js"),
    read("src", "demo", "sample-data.json"),
  ]);
  // "<" is escaped so that nothing in the data can end the script.
  const data = JSON.stringify(JSON.parse(sample)).replaceAll("<", "\\u003c");
  const scripts = `<script>window.__BUGBUSTER_SAMPLE__ = ${data};</script>\n<script>${backend}</script>`;
  let html = replaceOnce(dashboard, "<title>BugBuster</title>", `<title>${title}</title>\n${head}\n${scripts}`);
  html = replaceOnce(html, "</body>", `${bar}\n</body>`);
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
}
