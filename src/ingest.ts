import { loadManifest, PRODUCT_PATTERN, telemetryEnabled } from "./manifest.ts";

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
  occurred_at?: string;
  channel?: string;
  os_version?: string;
  runtime_version?: string;
  session_id?: string;
  report_id?: string;
};

const MAX_BODY_BYTES = 64 * 1024;
const MAX_BATCH_SIZE = 100;
const MAX_STRING_LENGTH = 128;
// Analytics Engine rejects indexes above 96 bytes.
const MAX_INDEX_BYTES = 96;
const EVENT_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UTC_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;

/** Reserved event name under which rejected batches are counted; clients cannot send it. */
export const REJECTED_EVENT = "ingest.rejected";

const OPTIONAL_STRINGS = {
  version: MAX_STRING_LENGTH,
  os: MAX_STRING_LENGTH,
  arch: MAX_STRING_LENGTH,
  interface: MAX_STRING_LENGTH,
  command: MAX_STRING_LENGTH,
  feature: MAX_STRING_LENGTH,
  error_code: MAX_STRING_LENGTH,
  occurred_at: 40,
  channel: MAX_STRING_LENGTH,
  os_version: 64,
  runtime_version: 64,
  session_id: 36,
  report_id: 32
};

const encoder = new TextEncoder();

export const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "content-type": "application/json; charset=utf-8" }
});

const validString = (value: unknown, max = MAX_STRING_LENGTH): value is string => typeof value === "string" && value.length > 0 && value.length <= max;

function parseEvent(value: unknown): TelemetryEvent | null {
  if (!value || typeof value !== "object") return null;
  const event = value as Record<string, unknown>;
  if (!validString(event.name) || !EVENT_PATTERN.test(event.name) || event.name === REJECTED_EVENT) return null;
  if (!validString(event.anonymous_id) || encoder.encode(event.anonymous_id).byteLength > MAX_INDEX_BYTES) return null;
  for (const [key, max] of Object.entries(OPTIONAL_STRINGS)) {
    const field = event[key];
    if (field !== undefined && !validString(field, max)) return null;
  }
  if (event.duration_ms !== undefined && (typeof event.duration_ms !== "number" || !Number.isFinite(event.duration_ms) || event.duration_ms < 0)) return null;
  if (event.success !== undefined && typeof event.success !== "boolean") return null;
  if (event.session_id !== undefined && !UUID_PATTERN.test(event.session_id as string)) return null;
  if (event.occurred_at !== undefined && (!UTC_TIME_PATTERN.test(event.occurred_at as string) || Number.isNaN(Date.parse(event.occurred_at as string)))) return null;
  return event as TelemetryEvent;
}

// Column positions are permanent: only append (see FIELDS in analytics.ts).
function writeEvent(dataset: AnalyticsEngineDataset, product: string, event: TelemetryEvent) {
  dataset.writeDataPoint({
    indexes: [event.anonymous_id],
    blobs: [
      product, event.name, event.version ?? "", event.os ?? "", event.arch ?? "", event.interface ?? "", event.command ?? "", event.feature ?? "", event.error_code ?? "",
      event.channel ?? "", event.os_version ?? "", event.runtime_version ?? "", event.session_id ?? "", event.report_id ?? "", event.occurred_at ?? ""
    ],
    // double4 is has_duration: 1 present, -1 absent; rows written before it existed read 0.
    doubles: [1, event.duration_ms ?? 0, event.success === undefined ? -1 : event.success ? 1 : 0, event.duration_ms === undefined ? -1 : 1]
  });
}

export async function ingest(request: Request, env: Env, product: string): Promise<Response> {
  // The IP only keys the counter; it is never stored or logged.
  const { success } = await env.INGEST_LIMITER.limit({ key: request.headers.get("cf-connecting-ip") ?? "unknown" });
  if (!success) return json({ error: "rate_limited" }, 429);
  if (!PRODUCT_PATTERN.test(product)) return json({ error: "invalid_product" }, 400);
  const manifest = await loadManifest(env.PRODUCTS);
  if (!manifest) return json({ error: "manifest_unavailable" }, 503);
  if (!telemetryEnabled(manifest, product)) return json({ error: "unknown_product" }, 404);

  const reject = (error: string, status: number) => {
    env.TELEMETRY.writeDataPoint({
      indexes: [REJECTED_EVENT],
      blobs: [product, REJECTED_EVENT, "", "", "", "", "", "", error],
      doubles: [1, 0, -1, -1]
    });
    return json({ error }, status);
  };

  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) return reject("unsupported_media_type", 415);
  const contentLength = Number(request.headers.get("content-length") ?? 0);
  if (contentLength > MAX_BODY_BYTES) return reject("payload_too_large", 413);

  let body: unknown;
  try {
    const text = await request.text();
    if (encoder.encode(text).byteLength > MAX_BODY_BYTES) return reject("payload_too_large", 413);
    body = JSON.parse(text);
  } catch {
    return reject("invalid_json", 400);
  }

  if (!body || typeof body !== "object") return reject("invalid_payload", 400);
  const { schema, events } = body as { schema?: unknown; events?: unknown };
  if (schema !== 1 || !Array.isArray(events) || events.length === 0 || events.length > MAX_BATCH_SIZE) return reject("invalid_payload", 400);

  const parsed = events.map(parseEvent);
  if (parsed.some(event => event === null)) return reject("invalid_event", 400);
  for (const event of parsed as TelemetryEvent[]) writeEvent(env.TELEMETRY, product, event);
  return json({ accepted: parsed.length }, 202);
}
