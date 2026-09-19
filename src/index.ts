interface Env {
  TELEMETRY: AnalyticsEngineDataset;
}

type TelemetryEvent = {
  name: string;
  anonymous_id: string;
  version?: string;
  os?: string;
  arch?: string;
  interface?: string;
  command?: string;
  feature?: string;
  error_code?: string;
  duration_ms?: number;
  success?: boolean;
};

const MAX_BODY_BYTES = 64 * 1024;
const MAX_BATCH_SIZE = 100;
const MAX_STRING_LENGTH = 128;
const PRODUCT_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
const EVENT_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "content-type": "application/json; charset=utf-8" }
});

const validString = (value: unknown, max = MAX_STRING_LENGTH): value is string => typeof value === "string" && value.length > 0 && value.length <= max;

function parseEvent(value: unknown): TelemetryEvent | null {
  if (!value || typeof value !== "object") return null;
  const event = value as Record<string, unknown>;
  if (!validString(event.name) || !EVENT_PATTERN.test(event.name)) return null;
  if (!validString(event.anonymous_id)) return null;
  for (const key of ["version", "os", "arch", "interface", "command", "feature", "error_code"]) {
    const field = event[key];
    if (field !== undefined && !validString(field)) return null;
  }
  if (event.duration_ms !== undefined && (typeof event.duration_ms !== "number" || !Number.isFinite(event.duration_ms) || event.duration_ms < 0)) return null;
  if (event.success !== undefined && typeof event.success !== "boolean") return null;
  return event as TelemetryEvent;
}

function writeEvent(env: Env, product: string, event: TelemetryEvent) {
  env.TELEMETRY.writeDataPoint({
    indexes: [event.anonymous_id],
    blobs: [product, event.name, event.version ?? "", event.os ?? "", event.arch ?? "", event.interface ?? "", event.command ?? "", event.feature ?? "", event.error_code ?? ""],
    doubles: [1, event.duration_ms ?? 0, event.success === undefined ? -1 : event.success ? 1 : 0]
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") return json({ ok: true });

    const match = url.pathname.match(/^\/v1\/products\/([^/]+)\/events$/);
    if (!match) return json({ error: "not_found" }, 404);
    if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
    if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) return json({ error: "unsupported_media_type" }, 415);

    const product = match[1];
    if (!PRODUCT_PATTERN.test(product)) return json({ error: "invalid_product" }, 400);
    const contentLength = Number(request.headers.get("content-length") ?? 0);
    if (contentLength > MAX_BODY_BYTES) return json({ error: "payload_too_large" }, 413);

    let body: unknown;
    try {
      const text = await request.text();
      if (new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES) return json({ error: "payload_too_large" }, 413);
      body = JSON.parse(text);
    } catch {
      return json({ error: "invalid_json" }, 400);
    }

    if (!body || typeof body !== "object") return json({ error: "invalid_payload" }, 400);
    const { schema, events } = body as { schema?: unknown; events?: unknown };
    if (schema !== 1 || !Array.isArray(events) || events.length === 0 || events.length > MAX_BATCH_SIZE) return json({ error: "invalid_payload" }, 400);

    const parsed = events.map(parseEvent);
    if (parsed.some(event => event === null)) return json({ error: "invalid_event" }, 400);
    for (const event of parsed as TelemetryEvent[]) writeEvent(env, product, event);
    return json({ accepted: parsed.length }, 202);
  }
} satisfies ExportedHandler<Env>;