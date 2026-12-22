import { bindings, defineConfig } from "cf/config";

// Deploy-time variables may live in the gitignored .env beside this file; the shell wins.
try {
  process.loadEnvFile(new URL(".env", import.meta.url));
} catch (error) {
  // No .env file: the variables come from the shell.
  if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
}

// The custom domain stays out of the repository. Failing here keeps a deploy from silently dropping it.
const domain = process.env.WORKER_DOMAIN;
if (!domain) throw new Error("Set WORKER_DOMAIN to the hostname that serves this Worker (any value, such as localhost, for local work).");

export default defineConfig({
  worker: {
    name: "telemetry",
    entrypoint: "src/index.ts",
    compatibilityDate: "2026-09-19",
    // node:async_hooks, used by the MCP handler.
    compatibilityFlags: ["nodejs_als"],
    // Only the custom domain serves this Worker.
    workersDev: false,
    previewUrls: false,
    domains: [domain],
    // Invocation logs would keep request headers, including client IPs.
    observability: {
      enabled: false,
      logs: { enabled: false, invocationLogs: false }
    },
    // Replace the <...> ids after creating the resources (README, "First deploy").
    env: {
      TELEMETRY: bindings.analyticsEngineDataset({ name: "telemetry_events" }),
      ANALYTICS_SQL: bindings.analyticsSql({}),
      PRODUCTS: bindings.kv({ id: "<PRODUCT_MANIFEST_KV_ID>" }),
      DB: bindings.d1({ name: "telemetry", id: "<TELEMETRY_D1_ID>" }),
      // Per client IP on ingest; far above what one CodeMCP or Mewsenger install sends.
      INGEST_LIMITER: bindings.rateLimit({ namespace: "1001", simple: { limit: 100, period: 60 } }),
      MCP_HOSTNAME: bindings.text(domain),
      POLICY_AUD: bindings.text(""),
      ACCESS_TOKEN_NAME: bindings.text("mcp-agent")
    }
  }
});
