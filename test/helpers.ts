import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/index.ts";

export const AUD = "test-aud";

type Sql = { query: string; params: Record<string, string | number> };

export const manifestText = readFileSync(new URL("../products.json", import.meta.url), "utf8");

/** D1 subset backed by SQLite running the real migration. */
function database() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(readFileSync(new URL("../migrations/0001_annotations.sql", import.meta.url), "utf8"));
  const statement = (sql: string, values: (string | number | null)[]) => ({
    bind: (...next: (string | number | null)[]) => statement(sql, next),
    run: async () => ({ meta: { changes: Number(sqlite.prepare(sql).run(...values).changes) } }),
    all: async () => ({ results: sqlite.prepare(sql).all(...values) })
  });
  return { prepare: (sql: string) => statement(sql, []) };
}

export function fakeEnv(options: { manifest?: () => string | null; analytics?: (sql: Sql) => Record<string, unknown>[]; rateLimit?: (key: string) => boolean } = {}) {
  const points: { indexes: string[]; blobs: string[]; doubles: number[] }[] = [];
  const queries: Sql[] = [];
  let stored: string | undefined;
  const env = {
    TELEMETRY: { writeDataPoint: (point: (typeof points)[number]) => points.push(point) },
    PRODUCTS: {
      get: async () => stored ?? (options.manifest ?? (() => manifestText))(),
      put: async (_key: string, value: string) => { stored = value; }
    },
    ANALYTICS_SQL: {
      query: async (sql: Sql) => {
        queries.push(sql);
        return { data: options.analytics?.(sql) ?? [] };
      }
    },
    DB: database(),
    INGEST_LIMITER: { limit: async ({ key }: { key: string }) => ({ success: options.rateLimit?.(key) ?? true }) },
    MCP_HOSTNAME: "telemetry.example.com",
    POLICY_AUD: AUD,
    ACCESS_TOKEN_NAME: "mcp-agent"
  } as unknown as Env;
  return { env, points, queries, stored: () => stored };
}

export function request(env: Env, path: string, init?: RequestInit, access?: { aud: string }) {
  return worker.fetch(new Request(`https://telemetry.example.com${path}`, init), env, { access, props: {} } as never);
}

export function post(env: Env, product: string, body: unknown, headers: Record<string, string> = { "content-type": "application/json" }) {
  return request(env, `/v1/products/${product}/events`, { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });
}

export async function rpc(env: Env, method: string, params: unknown) {
  const response = await request(env, "/mcp", {
    method: "POST",
    headers: { host: "telemetry.example.com", "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
  }, { aud: AUD });
  const body = await response.text();
  return JSON.parse(body.startsWith("{") ? body : body.split("\n").find(line => line.startsWith("data: "))!.slice(6));
}

export async function callTool(env: Env, name: string, args: unknown) {
  const { result } = await rpc(env, "tools/call", { name, arguments: args });
  const text = result.content[0].text as string;
  return { isError: result.isError === true, text, data: result.isError ? undefined : JSON.parse(text) };
}
