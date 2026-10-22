import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    // Wrangler bundles .md as text via `rules`; Vite needs the same treatment in tests.
    {
      name: "markdown-as-text",
      transform(code, id) {
        if (id.endsWith(".md")) return { code: `export default ${JSON.stringify(code)};`, map: null };
      },
    },
    cloudflareTest(async () => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      // Tests use fake model adapters; never reach the real Workers AI binding.
      remoteBindings: false,
      miniflare: {
        bindings: {
          TEST_MIGRATIONS: await readD1Migrations("./migrations"),
          TURNSTILE_SECRET_KEY: "test-secret",
          IP_HASH_SECRET: "test-ip-secret",
          DAILY_LIMIT: "3",
          GLOBAL_DAILY_LIMIT: "100",
          // Tests are written for Workers AI first; the ones about Anthropic first set it themselves.
          MODEL_PROVIDER: "workers-ai",
          // Tests are written for a backup on any failure; the "limits" ones set it themselves.
          MODEL_FALLBACK_ON: "any",
          // Paid overflow off unless a test turns it on (with a fake adapter). The key is blanked
          // so a real one in a local .dev.vars never reaches the tests.
          MODEL_FALLBACK: "",
          PAID_DAILY_LIMIT: "0",
          ANTHROPIC_API_KEY: "",
          POPULAR_MIN_COUNT: "2",
          DEBUG_META: "0",
        },
      },
    })),
  ],
  test: {
    include: ["worker/test/**/*.test.ts"],
    setupFiles: ["./worker/test/apply-migrations.ts"],
  },
});
