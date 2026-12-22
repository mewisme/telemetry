import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { PRODUCT_PATTERN, telemetryEnabled, type Manifest } from "../src/manifest.ts";

const manifest = JSON.parse(readFileSync(new URL("../products.json", import.meta.url), "utf8")) as Manifest;

// Runs before `pnpm manifest:push`: a bad file would stop ingestion for both services.
test("products.json is safe to push", () => {
  assert.equal(manifest.schema, 1);
  assert.deepEqual(Object.keys(manifest), ["schema", "products"]);
  for (const [product, services] of Object.entries(manifest.products)) {
    assert.match(product, PRODUCT_PATTERN);
    assert.ok(Object.keys(services).length > 0, product);
    for (const [service, settings] of Object.entries(services)) {
      assert.ok(service === "telemetry" || service === "diagnostics", `${product}.${service}`);
      assert.deepEqual(Object.keys(settings), ["enabled"], `${product}.${service}`);
      assert.equal(typeof (settings as { enabled: unknown }).enabled, "boolean", `${product}.${service}`);
    }
  }
  // Removing either of these silently drops events from shipped clients.
  assert.ok(telemetryEnabled(manifest, "codemcp"));
  assert.ok(telemetryEnabled(manifest, "mewsenger"));
});
