import { defineConfig } from "astro/config";
import { loadEnv } from "vite";

const env = loadEnv(process.env.NODE_ENV === "development" ? "development" : "production", process.cwd(), "");

// Static output served by the API Worker (Workers Static Assets, see ../worker/wrangler.jsonc).
export default defineConfig({
  // Set SITE_URL once the domain is decided; enables the canonical URL and og:url.
  site: env.SITE_URL || undefined,
  output: "static",
  // Keep every script and stylesheet external so the CSP needs no 'unsafe-inline' or hashes.
  build: { inlineStylesheets: "never", format: "directory" },
  devToolbar: { enabled: false },
  vite: {
    plugins: [
      {
        name: "pretendard-font-display-optional",
        transform(code, id) {
          if (id.includes("pretendardvariable-dynamic-subset.css")) {
            return { code: code.replaceAll("font-display: swap", "font-display: optional"), map: null };
          }
        },
      },
    ],
    build: { assetsInlineLimit: 0 },
    server: {
      // `astro dev` talks to `wrangler dev` for the API.
      proxy: { "/api": "http://localhost:8787" },
      // src/scripts/app.ts shares direction detection with ../worker/src/text.ts.
      fs: { allow: [".."] },
    },
  },
});
