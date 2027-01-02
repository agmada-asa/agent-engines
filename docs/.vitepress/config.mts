import { fileURLToPath } from "node:url";
import { defineConfig, type HeadConfig } from "vitepress";
import llmstxt, { copyOrDownloadAsMarkdownButtons } from "vitepress-plugin-llms";
import { rewriteMarkdownLinks } from "./markdown-links";

export default defineConfig({
  // Links in the Markdown copies for agents point at the published Markdown.
  async buildEnd(site) {
    await rewriteMarkdownLinks(site.outDir, "https://agent-engines.allenasa.com");
  },
  title: "agent-engines",
  description: "One TypeScript API for Codex, Claude and any agent that speaks ACP.",
  // Served at the root of its own domain, agent-engines.allenasa.com (GitHub Pages custom domain).
  base: "/",
  cleanUrls: true,
  lastUpdated: true,
  // Light and dark mode follow the system until the reader picks one with the toggle.
  appearance: true,
  head: [
    ["meta", { name: "theme-color", media: "(prefers-color-scheme: light)", content: "#f3f0e8" }],
    ["meta", { name: "theme-color", media: "(prefers-color-scheme: dark)", content: "#0d0c0a" }],
  ],
  // Link previews for chat apps and social sites: one picture (public/og.png), each page's own title and description.
  transformHead({ page, title, description }) {
    const home = page === "index.md";
    const openGraph = {
      "og:type": "website",
      "og:site_name": "agent-engines",
      "og:url": `https://agent-engines.allenasa.com/${home ? "" : page.replace(/\.md$/, "")}`,
      "og:title": home ? "agent-engines · One API for coding agents" : title,
      "og:description": home ? "Run Codex, Claude and any ACP agent from one TypeScript API." : description,
      "og:image": "https://agent-engines.allenasa.com/og.png",
      "og:image:type": "image/png",
      "og:image:width": "1200",
      "og:image:height": "630",
      "og:image:alt": "agent-engines: One API for coding agents, with logos for Claude, Antigravity, Codex and OpenCode.",
    };
    return [
      ...Object.entries(openGraph).map(([property, content]): HeadConfig => ["meta", { property, content }]),
      ["meta", { name: "twitter:card", content: "summary_large_image" }],
    ];
  },
  markdown: {
    config(md) {
      md.use(copyOrDownloadAsMarkdownButtons, { showDownload: false });
    },
  },
  // Writes llms.txt, llms-full.txt and a Markdown copy of every page, for coding agents.
  vite: {
    resolve: {
      alias: [
        // Our own "Open in ChatGPT / Claude" prompt; see theme/open-in-ai.ts.
        {
          find: /^\.\/composables\/copy-or-download-as-markdown-buttons$/,
          replacement: fileURLToPath(new URL("./theme/open-in-ai.ts", import.meta.url)),
        },
      ],
    },
    plugins: [
      llmstxt({
        domain: "https://agent-engines.allenasa.com",
        details:
          "agent-engines is an npm package (Node 22+, ESM only) that runs Codex, Claude and ACP agents through one API of threads, turns and events. If you are a coding agent adding it to someone's project, follow [Set up with a coding agent](https://agent-engines.allenasa.com/guide/agent-setup.md) step by step.",
      }),
    ],
  },
  themeConfig: {
    nav: [
      { text: "Guide", link: "/guide/getting-started" },
      { text: "Runtimes", link: "/runtimes/capabilities" },
      { text: "Reference", link: "/reference/api" },
      { text: "npm", link: "https://www.npmjs.com/package/agent-engines" },
    ],
    sidebar: [
      {
        text: "Guide",
        items: [
          { text: "Getting started", link: "/guide/getting-started" },
          { text: "Set up with a coding agent", link: "/guide/agent-setup" },
          { text: "Sign-in and billing", link: "/guide/sign-in" },
          { text: "Models, effort and speed", link: "/guide/models" },
          { text: "Threads and history", link: "/guide/threads" },
          { text: "Steer, stop and carry on", link: "/guide/steer-and-stop" },
          { text: "Events", link: "/guide/events" },
          { text: "Agent features", link: "/guide/agent-features" },
          { text: "Processes and failures", link: "/guide/processes" },
        ],
      },
      {
        text: "Runtimes",
        items: [
          { text: "Capabilities", link: "/runtimes/capabilities" },
          { text: "ACP agents", link: "/runtimes/acp" },
          { text: "Versions and updates", link: "/runtimes/updates" },
          { text: "Compatibility checks", link: "/runtimes/compatibility" },
        ],
      },
      {
        text: "Reference",
        items: [
          { text: "Public API", link: "/reference/api" },
          { text: "Thread options", link: "/reference/thread-options" },
        ],
      },
      {
        text: "Project",
        items: [{ text: "Development", link: "/development" }],
      },
    ],
    socialLinks: [{ icon: "github", link: "https://github.com/agmada-asa/agent-engines" }],
    search: { provider: "local" },
    editLink: {
      pattern: "https://github.com/agmada-asa/agent-engines/edit/main/docs/:path",
      text: "Edit this page on GitHub",
    },
    footer: {
      message: "Released under the MIT Licence. Not affiliated with OpenAI, Anthropic or the ACP project.",
    },
  },
});
