import type { Theme } from "vitepress";
import { h } from "vue";
// The same theme as "vitepress/theme", without its Inter stylesheet, which
// would otherwise fetch a font from a CDN that this site never shows.
import DefaultTheme from "vitepress/theme-without-fonts";
import "@fontsource-variable/instrument-sans";
// Archivo with its width axis, for the expanded display headlines.
import "@fontsource-variable/archivo/wdth.css";
import "./custom.css";
import HeroAgents from "./HeroAgents.vue";
import HomeHighlights from "./HomeHighlights.vue";
// "Copy page" and "Open in ChatGPT / Claude" under each page title, for readers
// who want to hand a page to their coding agent.
import CopyOrDownloadAsMarkdownButtons from "vitepress-plugin-llms/vitepress-components/CopyOrDownloadAsMarkdownButtons.vue";

const theme: Theme = {
  extends: DefaultTheme,
  enhanceApp({ app }) {
    app.component("CopyOrDownloadAsMarkdownButtons", CopyOrDownloadAsMarkdownButtons);
  },
  Layout: () =>
    h(DefaultTheme.Layout, null, {
      "home-hero-before": () => h(HeroAgents),
      "home-features-before": () => h(HomeHighlights),
    }),
};

export default theme;
