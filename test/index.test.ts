import assert from "node:assert/strict";
import test from "node:test";
import worker from "../src/index.ts";

const points: unknown[] = [];
const env = { TELEMETRY: { writeDataPoint: (point: unknown) => points.push(point) } } as never;

test("serves health", async () => {
  const response = await worker.fetch(new Request("https://example.com/health"), env, {} as never);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
});

test("accepts valid telemetry", async () => {
  points.length = 0;
  const response = await worker.fetch(new Request("https://example.com/v1/products/cm/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        schema: 1,
        events: [{ name: "command.executed", anonymous_id: "test-install", version: "0.4.0", os: "linux", arch: "amd64", interface: "cli", command: "doctor", duration_ms: 12, success: true }]
      })
    }), env, {} as never);
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { accepted: 1 });
  assert.equal(points.length, 1);
});

test("rejects invalid events", async () => {
  const response = await worker.fetch(new Request("https://example.com/v1/products/cm/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ schema: 1, events: [{ name: "bad event", anonymous_id: "x" }] })
    }), env, {} as never);
  assert.equal(response.status, 400);
});