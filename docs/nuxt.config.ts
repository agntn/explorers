import { fileURLToPath } from "node:url";
import { explorersTheme } from "./shiki-theme";

/** Bundled from the checkout's sources: no dist/ needed, its imports resolve from the root. */
const librarySource = fileURLToPath(new URL("../src/index.ts", import.meta.url));

export default defineNuxtConfig({
  extends: ["docus"],
  alias: {
    "@agntn/explorers": librarySource,
  },
  devtools: { enabled: false },
  telemetry: false,
  site: {
    url: "https://explorers.agntn.dev",
    name: "@agntn/explorers",
  },
  /** The explorer pages have no markdown twin, so agents get the page itself, not a `/raw` 404. */
  agentDiscovery: {
    excludePrefixes: { extend: ["/explorer"] },
  },
  /** Docus lists `content/` only and leaves app routes out, so the explorer pages come from here. */
  sitemap: {
    sources: ["/api/__sitemap__/pages"],
  },
  /** Spelled out, or agent discovery piles every page into one list and titles the landing `/`. */
  llms: {
    title: "@agntn/explorers",
    description:
      "Twenty-five block explorer APIs behind one TypeScript contract: balances, transactions, token transfers, contracts, tokens, gas and blocks on 34 chains. Library, CLI and agent tools.",
    sections: [
      {
        title: "Guide",
        contentCollection: "docs",
        contentFilters: [{ field: "path", operator: "LIKE", value: "/guide%" }],
      },
      {
        title: "Providers",
        contentCollection: "docs",
        contentFilters: [{ field: "path", operator: "LIKE", value: "/providers%" }],
      },
      {
        title: "Tools",
        description: "Pages that run the library through the docs worker rather than from Markdown.",
        links: [
          {
            title: "Explorer",
            description:
              "Search an address, an ENS name, a transaction hash or a block number on any of the 34 chains and open its page.",
            href: "https://explorers.agntn.dev/explorer",
          },
          {
            title: "Gas",
            description: "Current fee suggestions on every chain with a provider that quotes them.",
            href: "https://explorers.agntn.dev/explorer/gas",
          },
          {
            title: "Providers",
            description: "Which providers the docs worker holds a key for, and what each one serves.",
            href: "https://explorers.agntn.dev/explorer/providers",
          },
        ],
      },
    ],
    notes: [
      "Every provider, chain and capability on the site comes from the published @agntn/explorers registry; explorer answers are live reads through the docs worker, cached for a while.",
    ],
  },
  /** Docus pages define their own OG images; the alt text is the one thing they leave unset. */
  ogImage: {
    defaults: {
      alt: "@agntn/explorers: twenty-five block explorer APIs, one shape",
    },
  },
  icon: {
    clientBundle: {
      icons: [
        "lucide:archive",
        "lucide:arrow-down",
        "lucide:arrow-left",
        "lucide:arrow-left-right",
        "lucide:arrow-right",
        "lucide:arrow-up",
        "lucide:arrow-up-right",
        "lucide:book-marked",
        "lucide:book-open",
        "lucide:bot",
        "lucide:box",
        "lucide:chart-column",
        "lucide:check",
        "lucide:check-circle",
        "lucide:chevron-down",
        "lucide:chevron-left",
        "lucide:chevron-right",
        "lucide:chevrons-up-down",
        "lucide:circle-x",
        "lucide:copy",
        "lucide:database",
        "lucide:expand",
        "lucide:external-link",
        "lucide:eye",
        "lucide:file-code",
        "lucide:fuel",
        "lucide:globe",
        "lucide:info",
        "lucide:layers",
        "lucide:leaf",
        "lucide:library",
        "lucide:link",
        "lucide:list",
        "lucide:loader-circle",
        "lucide:network",
        "lucide:plus",
        "lucide:radio-tower",
        "lucide:receipt",
        "lucide:receipt-text",
        "lucide:refresh-cw",
        "lucide:route",
        "lucide:scan-search",
        "lucide:search",
        "lucide:server",
        "lucide:sliders-horizontal",
        "lucide:square-function",
        "lucide:sun",
        "lucide:sunrise",
        "lucide:terminal",
        "lucide:triangle-alert",
        "lucide:waves",
        "lucide:wallet",
        "lucide:x",
        "lucide:zap",
        "simple-icons:github",
        "simple-icons:npm",
        "token:ada",
        "token:apt",
        "token:ar",
        "token:arbitrum-one",
        "token:avax",
        "token:base",
        "token:bch",
        "token:berachain",
        "token:bnb",
        "token:bsv",
        "token:btc",
        "token:btg",
        "token:dcr",
        "token:eth",
        "token:gno",
        "token:linea",
        "token:ltc",
        "token:near",
        "token:op",
        "token:pol",
        "token:scroll",
        "token:sol",
        "token:sui",
        "token:ton",
        "token:trx",
        "token:xec",
        "token:xlm",
        "token:xrp",
        "token:zec",
        "token:zksync",
        "vscode-icons:file-type-js",
        "vscode-icons:file-type-json",
        "vscode-icons:file-type-shell",
        "vscode-icons:file-type-typescript",
      ],
    },
  },
  colorMode: {
    preference: "dark",
  },
  app: {
    head: {
      link: [
        { rel: "icon", type: "image/svg+xml", href: "/favicon.svg" },
        { rel: "apple-touch-icon", sizes: "180x180", href: "/apple-touch-icon.png" },
        { rel: "manifest", href: "/site.webmanifest" },
      ],
      meta: [
        { name: "theme-color", media: "(prefers-color-scheme: dark)", content: "#0b0d10" },
        { name: "theme-color", media: "(prefers-color-scheme: light)", content: "#eef1f4" },
        { name: "apple-mobile-web-app-title", content: "explorers" },
        { name: "author", content: "oritwoen" },
        { property: "og:locale", content: "en_US" },
      ],
    },
  },
  /** Docus ships an MCP endpoint that wants the Cloudflare Agents SDK on Workers. Not needed. */
  mcp: {
    enabled: false,
  },
  /** The chain matrix moved under Providers. Prerendered, its 301 turns into a blank 200 page. */
  routeRules: {
    "/chains": { redirect: { to: "/providers/chains", statusCode: 301 }, prerender: false },
  },
  nitro: {
    preset: "cloudflare_module",
    compatibilityDate: "2026-09-03",
    cloudflare: {
      deployConfig: true,
      nodeCompat: true,
    },
  },
  /** Nuxt's own prerender option; `nitro.prerender` is deprecated since 4.6. */
  prerender: {
    crawlLinks: true,
    routes: [
      "/",
      "/explorer",
      "/explorer/gas",
      "/explorer/providers",
      "/sitemap.xml",
      "/robots.txt",
      "/llms.txt",
      "/llms-full.txt",
    ],
    /** Entity pages read live data after mount; prerendering their shells would only bake in a stale sample. */
    ignore: ["/api", "/explorer/address", "/explorer/tx", "/explorer/block"],
  },
  compatibilityDate: "2026-09-03",
  /** In production the response cache lives in KV, so it survives isolates. */
  $production: {
    nitro: {
      storage: {
        cache: {
          driver: "cloudflare-kv-binding",
          binding: "CACHE",
        },
      },
    },
  },
  /** Fonts live in public/fonts and app/assets/fonts.css, where nuxt-og-image reads them from. */
  css: ["~/assets/fonts.css"],
  fonts: {
    families: [
      { name: "Figtree", provider: "local", weights: [400, 500] },
      { name: "Fira Code", provider: "local", weights: [400, 500] },
    ],
  },
  content: {
    database: {
      type: "d1",
      bindingName: "DB",
    },
    build: {
      markdown: {
        highlight: {
          theme: {
            default: explorersTheme,
            light: explorersTheme,
            dark: explorersTheme,
          },
        },
      },
    },
  },
});
