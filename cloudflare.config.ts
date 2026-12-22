import { bindings, defineConfig } from "cf/config";

// Deploy-time variables may live in the gitignored .env beside this file; the shell wins.
try {
  process.loadEnvFile(new URL(".env", import.meta.url));
} catch (error) {
  // No .env file: the variables come from the shell.
  if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
}

// Obviously fake stand-ins for `--mode development` (local dev and local KV/D1 commands).
const LOCAL_VALUES = {
  WORKER_DOMAIN: "localhost",
  PRODUCT_MANIFEST_KV_ID: "00000000000000000000000000000000",
  D1_DATABASE_ID: "00000000-0000-4000-8000-000000000000",
  ACCESS_POLICY_AUD: "local-development-aud"
};

export default defineConfig(({ mode }) => {
  // Values that identify the account or deployment stay out of the repository.
  const value = (name: keyof typeof LOCAL_VALUES) => {
    // Development never reads them, so it cannot reach real resources and a deploy in that mode cannot succeed.
    if (mode === "development") return LOCAL_VALUES[name];
    const set = process.env[name];
    if (!set) throw new Error(`Set ${name} in .env or the shell (see .env.example).`);
    return set;
  };

  return {
    worker: {
      name: "telemetry",
      entrypoint: "src/index.ts",
      compatibilityDate: "2026-09-19",
      // node:async_hooks, used by the MCP handler.
      compatibilityFlags: ["nodejs_als"],
      // Only the custom domain serves this Worker.
      workersDev: false,
      previewUrls: false,
      domains: [value("WORKER_DOMAIN")],
      // Invocation logs would keep request headers, including client IPs.
      observability: {
        enabled: false,
        logs: { enabled: false, invocationLogs: false }
      },
      env: {
        TELEMETRY: bindings.analyticsEngineDataset({ name: "telemetry_events" }),
        ANALYTICS_SQL: bindings.analyticsSql({}),
        PRODUCTS: bindings.kv({ id: value("PRODUCT_MANIFEST_KV_ID") }),
        DB: bindings.d1({ name: "telemetry", id: value("D1_DATABASE_ID") }),
        // Per client IP on ingest; far above what one CodeMCP or Mewsenger install sends.
        INGEST_LIMITER: bindings.rateLimit({ namespace: "1001", simple: { limit: 100, period: 60 } }),
        MCP_HOSTNAME: bindings.text(value("WORKER_DOMAIN")),
        POLICY_AUD: bindings.text(value("ACCESS_POLICY_AUD")),
        ACCESS_TOKEN_NAME: bindings.text("mcp-agent")
      }
    }
  };
});
