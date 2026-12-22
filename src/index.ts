import { ingest, json } from "./ingest.ts";
import { serveMcp } from "./mcp.ts";

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (request.method === "GET" && pathname === "/health") return json({ ok: true });
    if (pathname === "/mcp") {
      // Access protects the path; the Worker still denies anything Access did not authenticate for this app.
      if (!env.POLICY_AUD || ctx.access?.aud !== env.POLICY_AUD) return json({ error: "forbidden" }, 403);
      return serveMcp(request, env, ctx);
    }

    const match = pathname.match(/^\/v1\/products\/([^/]+)\/events$/);
    if (!match) return json({ error: "not_found" }, 404);
    if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
    return ingest(request, env, match[1]);
  }
} satisfies ExportedHandler<Env>;
