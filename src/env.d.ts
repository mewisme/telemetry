interface Env {
  TELEMETRY: AnalyticsEngineDataset;
  ANALYTICS_SQL: AnalyticsSQLBinding;
  PRODUCTS: KVNamespace;
  DB: D1Database;
  INGEST_LIMITER: RateLimit;
  /** Audience tag of the Access application on /mcp; empty denies every MCP request. */
  POLICY_AUD: string;
  /** Name of the Access service token, recorded as the annotation actor. */
  ACCESS_TOKEN_NAME: string;
}
