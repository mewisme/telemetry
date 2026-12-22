import assert from "node:assert/strict";
import test from "node:test";
import worker from "../src/index.ts";
import { loadManifest } from "../src/manifest.ts";
import { fakeEnv, manifestText, post, request } from "./helpers.ts";

const codemcpEvent = { name: "operation.completed", anonymous_id: "123e4567-e89b-12d3-a456-426614174000", version: "0.3.3", os: "windows", arch: "amd64", interface: "cli", command: "workspace.list", feature: "workspace.list", error_code: "unavailable", duration_ms: 42, success: true };
const batch = (...events: unknown[]) => ({ schema: 1, events });

test("serves health and 404s every unknown path", async () => {
  const { env } = fakeEnv();
  const health = await request(env, "/health");
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });
  for (const path of ["/", "/mcp/", "/admin", "/v1/products/codemcp", "/.well-known/oauth-authorization-server"]) {
    assert.equal((await request(env, path)).status, 404, path);
  }
});

test("accepts a CodeMCP batch with the existing columns in place", async () => {
  const { env, points } = fakeEnv();
  const response = await post(env, "codemcp", batch(codemcpEvent));
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { accepted: 1 });
  assert.deepEqual(points[0].indexes, [codemcpEvent.anonymous_id]);
  assert.deepEqual(points[0].blobs.slice(0, 9), ["codemcp", "operation.completed", "0.3.3", "windows", "amd64", "cli", "workspace.list", "workspace.list", "unavailable"]);
  assert.deepEqual(points[0].doubles, [1, 42, 1, 1]);
});

test("appends the new fields and marks an absent duration", async () => {
  const { env, points } = fakeEnv();
  const event = { name: "report.sent", anonymous_id: "a", occurred_at: "2026-12-22T01:02:03.004Z", channel: "stable", os_version: "10.0.26200", runtime_version: "143.0.1", session_id: "123e4567-e89b-12d3-a456-426614174000", report_id: "r_1" };
  assert.equal((await post(env, "mewsenger", batch(event))).status, 202);
  assert.deepEqual(points[0].blobs.slice(9), ["stable", "10.0.26200", "143.0.1", event.session_id, "r_1", event.occurred_at]);
  assert.deepEqual(points[0].doubles, [1, 0, -1, -1]);
});

test("rejects the whole batch for one bad event and counts it", async () => {
  const bad = [
    { name: "bad event", anonymous_id: "x" },
    { name: "ingest.rejected", anonymous_id: "x" },
    { name: "a", anonymous_id: "é".repeat(49) },
    { name: "a", anonymous_id: "x", occurred_at: "2026-12-22T01:02:03+07:00" },
    { name: "a", anonymous_id: "x", session_id: "not-a-uuid" },
    { name: "a", anonymous_id: "x", os_version: "1".repeat(65) },
    { name: "a", anonymous_id: "x", report_id: "r".repeat(33) },
    { name: "a", anonymous_id: "x", channel: null },
    { name: "a", anonymous_id: "x", feature: "" }
  ];
  for (const event of bad) {
    const { env, points } = fakeEnv();
    const response = await post(env, "codemcp", batch(codemcpEvent, event));
    assert.equal(response.status, 400, JSON.stringify(event));
    assert.deepEqual(points.map(point => [point.blobs[0], point.blobs[1], point.blobs[8]]), [["codemcp", "ingest.rejected", "invalid_event"]]);
  }
});

test("accepts a 96-byte anonymous_id", async () => {
  const { env } = fakeEnv();
  assert.equal((await post(env, "codemcp", batch({ name: "a", anonymous_id: "é".repeat(48) }))).status, 202);
});

test("counts other rejected batches by reason", async () => {
  const cases: [unknown, number, string, Record<string, string>?][] = [
    ["{", 400, "invalid_json"],
    [batch(), 400, "invalid_payload"],
    [batch(codemcpEvent), 415, "unsupported_media_type", { "content-type": "text/plain" }],
    ["x".repeat(64 * 1024 + 1), 413, "payload_too_large"]
  ];
  for (const [body, status, reason, headers] of cases) {
    const { env, points } = fakeEnv();
    assert.equal((await post(env, "codemcp", body, headers)).status, status, reason);
    assert.deepEqual(points.map(point => point.blobs[8]), [reason]);
  }
});

test("answers unknown or disabled products before reading the body, without counting them", async () => {
  const manifest = JSON.stringify({ schema: 1, products: { off: { telemetry: { enabled: false } }, diag: { diagnostics: { enabled: true } } } });
  const { env, points } = fakeEnv({ manifest: () => manifest });
  for (const product of ["off", "diag", "codemcp", "constructor"]) {
    const response = await post(env, product, "not json");
    assert.equal(response.status, 404, product);
    assert.deepEqual(await response.json(), { error: "unknown_product" });
  }
  assert.equal(points.length, 0);
});

test("rate limits per client IP before reading the body, without recording anything", async () => {
  const keys: string[] = [];
  const { env, points } = fakeEnv({ rateLimit: key => (keys.push(key), false) });
  const incoming = new Request("https://telemetry.example.com/v1/products/codemcp/events", {
    method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.7" }, body: JSON.stringify(batch(codemcpEvent))
  });
  const response = await worker.fetch(incoming, env, {} as never);
  assert.equal(response.status, 429);
  assert.deepEqual(await response.json(), { error: "rate_limited" });
  assert.equal(incoming.bodyUsed, false);
  assert.deepEqual(keys, ["203.0.113.7"]);
  assert.equal(points.length, 0);
});

test("answers 503 only while no manifest was ever valid", async () => {
  for (const broken of [null, "{", "{\"schema\":2,\"products\":{}}"]) {
    const { env } = fakeEnv({ manifest: () => broken });
    assert.equal((await post(env, "codemcp", batch(codemcpEvent))).status, 503, String(broken));
  }
});

test("caches the manifest for 60 s and keeps the last good copy", async () => {
  let text: string | null = manifestText;
  let reads = 0;
  const namespace = { get: async () => { reads++; return text; } } as unknown as KVNamespace;
  const first = await loadManifest(namespace, 1_000_000);
  await loadManifest(namespace, 1_059_000);
  assert.equal(reads, 1);
  text = "{";
  assert.deepEqual(await loadManifest(namespace, 1_061_000), first);
  text = null;
  assert.deepEqual(await loadManifest(namespace, 1_122_000), first);
  text = "{\"schema\":1,\"products\":{}}";
  assert.deepEqual(await loadManifest(namespace, 1_183_000), { schema: 1, products: {} });
});
