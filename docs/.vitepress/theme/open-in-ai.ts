// The "Open in ChatGPT / Claude" items under each page title come from
// vitepress-plugin-llms, whose prompt is "Read from <page> so I can ask
// questions about it". config.mts points the plugin's button component at
// this file instead, which keeps everything else and asks for help setting
// agent-engines up. If the plugin renames its composable, the alias stops
// matching and the plugin's own prompt comes back.

import {
  useCopyOrDownloadAsMarkdownButtons as useButtons,
  type MarkdownAiProvider,
} from "vitepress-plugin-llms/vitepress-components";

export * from "vitepress-plugin-llms/vitepress-components";

const SETUP_GUIDE = "https://agmada-asa.github.io/agent-engines/guide/agent-setup.md";

export function setupPrompt(page: string): string {
  const reading = page === SETUP_GUIDE ? page : `${page} and the setup guide at ${SETUP_GUIDE}`;
  return (
    `I want to use agent-engines, a TypeScript library for running Codex, Claude and ACP agents from a Node app. ` +
    `Read ${reading}. Then help me set it up in my project: ask what I'm building and which agents I want to run, ` +
    `and walk me through it step by step.`
  );
}

export function useCopyOrDownloadAsMarkdownButtons(...args: Parameters<typeof useButtons>) {
  const buttons = useButtons(...args);
  function openInAI(provider: MarkdownAiProvider): void {
    window.open(provider.url + encodeURIComponent(setupPrompt(buttons.markdownPageURL.value)), "_blank");
  }
  return { ...buttons, openInAI };
}
