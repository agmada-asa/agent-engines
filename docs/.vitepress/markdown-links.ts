// vitepress-plugin-llms copies each page's links as written, such as
// `/runtimes/acp` or `updates.md#acp-agents`. Read as raw Markdown, those point
// outside the site (it lives under /agent-engines/) or at HTML pages. After the
// build, this rewrites them in every generated .md file and llms-full.txt to
// absolute links to the Markdown copies, keeping anchors.

import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

function toMarkdownUrl(target: string, site: string, pageUrl: string | undefined): string | undefined {
  if (/^[a-z][a-z0-9+.-]*:|^#/i.test(target)) return undefined; // Already absolute, or an anchor on the same page.
  if (!target.startsWith("/") && !pageUrl) return undefined;
  const [path, anchor] = target.split("#", 2);
  let url = target.startsWith("/") ? `${site}${path}` : new URL(path, pageUrl).href;
  if (url.endsWith("/")) url += "index.md";
  else if (!/\.[a-z0-9]+$/i.test(url.split("/").pop() ?? "")) url += ".md";
  return anchor ? `${url}#${anchor}` : url;
}

export function absoluteMarkdownLinks(text: string, site: string): string {
  // Each page starts with front matter naming its own `url:`, which relative
  // links resolve against. llms-full.txt has one per page.
  let pageUrl: string | undefined;
  return text
    .split("\n")
    .map((line) => {
      const own = line.match(/^url: (https?:\/\/\S+)$/);
      if (own) {
        pageUrl = own[1];
        return line;
      }
      return line.replace(/\]\(([^)\s]+)\)/g, (link, target: string) => {
        const url = toMarkdownUrl(target, site, pageUrl);
        return url ? `](${url})` : link;
      });
    })
    .join("\n");
}

async function* files(dir: string): AsyncGenerator<string> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* files(path);
    else yield path;
  }
}

export async function rewriteMarkdownLinks(outDir: string, site: string): Promise<void> {
  for await (const path of files(outDir)) {
    if (!path.endsWith(".md") && !path.endsWith("llms-full.txt")) continue;
    const text = await readFile(path, "utf8");
    const rewritten = absoluteMarkdownLinks(text, site);
    if (rewritten !== text) await writeFile(path, rewritten);
  }
}
