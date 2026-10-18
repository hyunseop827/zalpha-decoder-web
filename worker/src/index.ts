import { handleDecode } from "./handle-decode";
import { error } from "./http";
import { log } from "./log";
import { handlePopular, rebuildPopular } from "./popular";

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
      log("unhandled", { path: pathname, message: err instanceof Error ? err.message : String(err) });
      return error("internal", "Internal error", 500);
    }
  },

  async scheduled(controller, env, ctx): Promise<void> {
    ctx.waitUntil(rebuildPopular(env, new Date(controller.scheduledTime)));
  },
} satisfies ExportedHandler<Env>;
