import { bindings, defineConfig } from "cf/config";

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
    domains: ["telemetry.example.com"],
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
      POLICY_AUD: bindings.text(""),
      ACCESS_TOKEN_NAME: bindings.text("mcp-agent")
    }
  }
});
