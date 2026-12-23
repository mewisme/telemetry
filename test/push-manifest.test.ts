import assert from "node:assert/strict";
import test from "node:test";
import { pushManifest } from "../scripts/push-manifest.ts";

function fakeCf(keys: string[]) {
  const calls: string[][] = [];
  return {
    calls,
    cf: (args: string[]) => {
      calls.push(args);
      return args[2] === "list" ? JSON.stringify(keys.map(name => ({ name }))) : "{}";
    }
  };
}

const puts = (calls: string[][]) => calls.filter(args => args[2] === "put");

test("seeds an empty namespace and replaces a stored manifest only with --force", () => {
  const empty = fakeCf(["products-old"]);
  pushManifest(["--namespace-id", "x"], empty.cf);
  assert.equal(puts(empty.calls).length, 1);

  const used = fakeCf(["products"]);
  assert.throws(() => pushManifest(["--namespace-id", "x"], used.cf), /--force/);
  assert.equal(puts(used.calls).length, 0);
  pushManifest(["--namespace-id", "x", "--force"], used.cf);
  assert.deepEqual(puts(used.calls), [["kv", "keys", "put", "products", "--file", "products.json", "--namespace-id", "x"]]);
});

test("writes nothing when the stored keys cannot be listed", () => {
  const calls: string[][] = [];
  assert.throws(() => pushManifest([], args => {
    calls.push(args);
    throw new Error("unauthorized");
  }), /unauthorized/);
  assert.equal(calls.length, 1);
});
