import assert from "node:assert/strict";
import test from "node:test";
import { compareVersions } from "../src/annotations.ts";
import { AUD, callTool, fakeEnv, post, request, rpc } from "./helpers.ts";

const target = { product: "mewsenger", name: "app.panic", error_code: "tray.rs" };
const recent = () => new Date(Date.now() - 86_400_000).toISOString();

const issueRows = (versions: string[]) => (sql: { query: string }) => {
  const row = { g0: "mewsenger", g1: "app.panic", g2: "", g3: "tray.rs" };
  return sql.query.includes("blob3 AS version")
    ? versions.map(version => ({ ...row, version, count: "1" }))
    : [{ ...row, count: "3", installs: "2", first_seen: "2026-12-01 00:00:00", last_seen: "2026-12-02 00:00:00", latest_install_id: "abc" }];
};

test("denies /mcp without Access authentication for this application", async () => {
  const { env } = fakeEnv();
  const init = { method: "POST", headers: { host: "telemetry.example.com" }, body: "{}" };
  assert.equal((await request(env, "/mcp", init)).status, 403);
  assert.equal((await request(env, "/mcp", init, { aud: "other" })).status, 403);
  assert.equal((await request({ ...env, POLICY_AUD: "" }, "/mcp", init, { aud: "" })).status, 403);
  assert.notEqual((await request(env, "/mcp", init, { aud: AUD })).status, 403);
});

test("lists exactly the telemetry tools, with annotate and add_product writing", async () => {
  const { env } = fakeEnv();
  const { result } = await rpc(env, "tools/list", {});
  const tools = result.tools as { name: string; annotations: { readOnlyHint: boolean } }[];
  assert.deepEqual(tools.map(tool => tool.name).sort(), ["add_product", "annotate", "annotations", "describe", "events", "query"]);
  assert.deepEqual(tools.filter(tool => !tool.annotations.readOnlyHint).map(tool => tool.name), ["annotate", "add_product"]);
});

test("binds every caller value as a parameter and clamps since to 90 days", async () => {
  const { env, queries } = fakeEnv();
  const hostile = "x' OR 1=1 --";
  const answer = await callTool(env, "query", {
    product: "mewsenger", since: "2020-01-01", group_by: ["version"], metrics: ["count", "installs", "duration_avg"],
    filters: [{ field: "error_code", op: "in", value: [hostile] }, { field: "feature", op: "prefix", value: hostile }, { field: "success", op: "eq", value: false }]
  });
  assert.equal(answer.isError, false, answer.text);
  const [{ query, params }] = queries;
  assert.ok(!query.includes(hostile));
  assert.equal(Object.values(params).filter(value => value === hostile).length, 2);
  assert.match(query, /blob9 IN \(\$p1\) AND startsWith\(blob8, \$p2\) = 1 AND double3 = \$p3 AND blob2 != 'ingest.rejected'/);
  assert.ok(Date.now() - Date.parse(params.since as string) < 90 * 86_400_000 + 60_000);
});

test("rejects fields outside the allowlist", async () => {
  const { env, queries } = fakeEnv();
  const { result, error } = await rpc(env, "tools/call", { name: "query", arguments: { since: recent(), group_by: ["blob1; DROP"] } });
  assert.ok(error || result.isError);
  assert.equal(queries.length, 0);
});

test("pages events with a cursor that pins the window, and strips control characters", async () => {
  const row = { timestamp: "2026-12-22 00:00:00", f_name: "a\u0007\u202eb", f_success: -1, duration_ms: 0, has_duration: -1 };
  const { env, queries } = fakeEnv({ analytics: () => [row, row] });
  const first = await callTool(env, "events", { product: "mewsenger", since: recent(), limit: 1 });
  assert.deepEqual(first.data.rows, [{ timestamp: row.timestamp, name: "ab" }]);
  await callTool(env, "events", { product: "mewsenger", since: recent(), limit: 1, cursor: first.data.next_cursor });
  assert.match(queries[1].query, /LIMIT 2 OFFSET 1$/);
  assert.deepEqual(queries[1].params, queries[0].params);
});

test("marks an issue fixed and reports regression only from fixed_in onwards", async () => {
  const versions = ["0.4.0"];
  const { env } = fakeEnv({ analytics: sql => issueRows(versions)(sql) });
  const issues = async (status?: string[]) => (await callTool(env, "query", { since: recent(), include_status: true, status })).data;

  assert.equal((await issues()).rows[0].status, "new");
  const written = await callTool(env, "annotate", { targets: [target], status: "fixed", fixed_in: "0.5.0", commit: "4dc7043" });
  assert.equal(written.isError, false, written.text);
  assert.equal((await issues()).rows[0].status, "fixed");
  assert.deepEqual((await issues(["new", "regressed"])).rows, []);

  versions.push("0.5.0");
  const [regressed] = (await issues(["regressed"])).rows;
  assert.deepEqual([regressed.status, regressed.fixed_in, regressed.count, regressed.installs], ["regressed", "0.5.0", 3, 2]);

  // A later note keeps the status; ignoring never regresses and stays visible as a count.
  await callTool(env, "annotate", { targets: [target], note: "seen again" });
  assert.equal((await issues()).rows[0].status, "regressed");
  await callTool(env, "annotate", { targets: [target], status: "ignored", note: "test noise" });
  assert.equal((await issues()).rows[0].status, "ignored");
  assert.equal((await issues(["new"])).ignored_count, 1);
});

test("keeps annotation history, newest first, with the token as actor", async () => {
  const { env } = fakeEnv();
  await callTool(env, "annotate", { targets: [target], status: "needs_info", tags: ["tray"] });
  await callTool(env, "annotate", { targets: [target], status: "new" });
  const page = await callTool(env, "annotations", { target, limit: 1 });
  assert.deepEqual([page.data.rows[0].status, page.data.rows[0].actor], ["new", "mcp-agent"]);
  const next = await callTool(env, "annotations", { target, limit: 1, cursor: page.data.next_cursor });
  assert.deepEqual([next.data.rows[0].status, next.data.rows[0].tags], ["needs_info", ["tray"]]);
  assert.equal(next.data.next_cursor, null);
});

test("refuses annotations that break the status rules or carry identifiers", async () => {
  const { env } = fakeEnv();
  const refused = [
    { targets: [target] },
    { targets: [target], status: "fixed" },
    { targets: [target], status: "fixed", fixed_in: "next" },
    { targets: [target], status: "passed", fixed_in: "0.5.0" },
    { targets: [target], status: "ignored" },
    { targets: [target], note: "install 123e4567-e89b-12d3-a456-426614174000" },
    { targets: [target], tags: ["123e4567e89b12d3a456426614174000"] },
    { targets: [target, { ...target, feature: "123e4567-e89b-12d3-a456-426614174000" }], note: "x" },
    { targets: [], note: "x" }
  ];
  for (const args of refused) assert.equal((await callTool(env, "annotate", args)).isError, true, JSON.stringify(args));
  assert.deepEqual((await callTool(env, "annotations", {})).data.rows, []);
  const sha = await callTool(env, "annotate", { targets: [target], note: "fixed by 4dc7043d73dfffe621861e517b3164e4ae4b9100" });
  assert.equal(sha.isError, false, sha.text);
});

test("annotates several issues in one call", async () => {
  const { env } = fakeEnv();
  const other = { product: "mewsenger", name: "command.failed", feature: "tray" };
  const written = await callTool(env, "annotate", { targets: [target, other], status: "fixed", fixed_in: "0.5.0" });
  assert.equal(written.data.annotated, 2, written.text);
  const { rows } = (await callTool(env, "annotations", { target: other })).data;
  assert.deepEqual(rows.map((row: Record<string, unknown>) => [row.name, row.feature, row.error_code, row.status]), [["command.failed", "tray", "", "fixed"]]);
  assert.equal((await callTool(env, "annotations", {})).data.rows.length, 2);
});

const event = { schema: 1, events: [{ name: "app.started", anonymous_id: "a", version: "1.0.0", success: true }] };

test("adds a product that can then send events, keeping the other entries", async () => {
  const { env, stored } = fakeEnv({ manifest: () => JSON.stringify({ schema: 1, note: "kept", products: { old: { diagnostics: { enabled: true, extra: 1 } } } }) });
  assert.equal((await post(env, "new-app", event)).status, 404);
  const added = await callTool(env, "add_product", { product: "new-app", services: ["telemetry", "telemetry"] });
  assert.deepEqual(added.data.added, ["telemetry"], added.text);
  assert.deepEqual(added.data.endpoints, { telemetry: "POST /v1/products/new-app/events" });
  assert.deepEqual(JSON.parse(stored()!), { schema: 1, note: "kept", products: { old: { diagnostics: { enabled: true, extra: 1 } }, "new-app": { telemetry: { enabled: true } } } });
  assert.equal((await post(env, "new-app", event)).status, 202);
  assert.deepEqual((await callTool(env, "describe", {})).data.products, {
    old: { telemetry: false, diagnostics: true },
    "new-app": { telemetry: true, diagnostics: false }
  });
  assert.deepEqual((await callTool(env, "add_product", { product: "new-app", services: ["telemetry"] })).data.added, []);
  assert.deepEqual((await callTool(env, "add_product", { product: "constructor", services: ["diagnostics"] })).data.added, ["diagnostics"]);
});

test("add_product writes nothing for a hand-disabled service, a bad name or a bad manifest", async () => {
  const manifests = [
    JSON.stringify({ schema: 1, products: { app: { telemetry: { enabled: false } } } }),
    JSON.stringify({ schema: 1, products: { other: { diagnostics: { enabled: "yes" } } } }),
    "not json",
    null
  ];
  for (const manifest of manifests) {
    const { env, stored } = fakeEnv({ manifest: () => manifest });
    assert.equal((await callTool(env, "add_product", { product: "app", services: ["telemetry"] })).isError, true, String(manifest));
    assert.equal(stored(), undefined);
  }
  const { env, stored } = fakeEnv();
  const { result, error } = await rpc(env, "tools/call", { name: "add_product", arguments: { product: "Bad Name", services: ["telemetry"] } });
  assert.ok(error || result.isError);
  assert.equal(stored(), undefined);
});

test("orders semantic versions including prereleases", () => {
  assert.equal(compareVersions("0.10.0", "0.9.9"), 1);
  assert.equal(compareVersions("1.0.0-rc.1", "1.0.0"), -1);
  assert.equal(compareVersions("1.0.0-rc.2", "1.0.0-rc.10"), -1);
  assert.equal(compareVersions("v1.2.3+build", "1.2.3"), 0);
  assert.equal(compareVersions("dev", "1.0.0"), undefined);
});
