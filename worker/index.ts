import { secondsUntilUtcMidnight } from "./day";
import { handleDecode } from "./handle-decode";
import { error, isStorageLimitError } from "./http";
import { log } from "./log";
import { handlePopular, runCron } from "./popular";

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const { pathname } = new URL(request.url);
    try {
      if (pathname === "/api/decode") {
        if (request.method !== "POST") return error("method_not_allowed", "Use POST", 405, { allow: "POST" });
        return await handleDecode(request, env, ctx);
      }
      if (pathname === "/api/popular") {
        if (request.method !== "GET" && request.method !== "HEAD") {
          return error("method_not_allowed", "Use GET", 405, { allow: "GET, HEAD" });
        }
        return await handlePopular(env);
      }
      return error("not_found", "Not found", 404);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // A free-plan daily limit isn't a bug: say when it lifts instead of a bare 500.
      if (isStorageLimitError(err)) {
        log("storage_limit", { path: pathname, message });
        return error("storage_limit", "The free plan's daily storage limit is reached", 503, {
          "retry-after": String(secondsUntilUtcMidnight(new Date())),
        });
      }
      log("unhandled", { path: pathname, message });
      return error("internal", "Internal error", 500);
    }
  },

  async scheduled(controller, env, ctx): Promise<void> {
    ctx.waitUntil(runCron(env, new Date(controller.scheduledTime)));
  },
} satisfies ExportedHandler<Env>;
