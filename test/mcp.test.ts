import assert from "node:assert/strict";
import test from "node:test";
import { compareVersions } from "../src/annotations.ts";
import { AUD, callTool, fakeEnv, request, rpc } from "./helpers.ts";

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

test("lists exactly the telemetry tools, with only annotate writing", async () => {
  const { env } = fakeEnv();
  const { result } = await rpc(env, "tools/list", {});
  const tools = result.tools as { name: string; annotations: { readOnlyHint: boolean } }[];
  assert.deepEqual(tools.map(tool => tool.name).sort(), ["annotate", "annotations", "describe", "events", "query"]);
  assert.deepEqual(tools.filter(tool => !tool.annotations.readOnlyHint).map(tool => tool.name), ["annotate"]);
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
  const written = await callTool(env, "annotate", { target, status: "fixed", fixed_in: "0.5.0", commit: "4dc7043" });
  assert.equal(written.isError, false, written.text);
  assert.equal((await issues()).rows[0].status, "fixed");
  assert.deepEqual((await issues(["new", "regressed"])).rows, []);

  versions.push("0.5.0");
  const [regressed] = (await issues(["regressed"])).rows;
  assert.deepEqual([regressed.status, regressed.fixed_in, regressed.count, regressed.installs], ["regressed", "0.5.0", 3, 2]);

  // A later note keeps the status; ignoring never regresses and stays visible as a count.
  await callTool(env, "annotate", { target, note: "seen again" });
  assert.equal((await issues()).rows[0].status, "regressed");
  await callTool(env, "annotate", { target, status: "ignored", note: "test noise" });
  assert.equal((await issues()).rows[0].status, "ignored");
  assert.equal((await issues(["new"])).ignored_count, 1);
});

test("keeps annotation history, newest first, with the token as actor", async () => {
  const { env } = fakeEnv();
  await callTool(env, "annotate", { target, status: "needs_info", tags: ["tray"] });
  await callTool(env, "annotate", { target, status: "new" });
  const page = await callTool(env, "annotations", { target, limit: 1 });
  assert.deepEqual([page.data.rows[0].status, page.data.rows[0].actor], ["new", "mcp-agent"]);
  const next = await callTool(env, "annotations", { target, limit: 1, cursor: page.data.next_cursor });
  assert.deepEqual([next.data.rows[0].status, next.data.rows[0].tags], ["needs_info", ["tray"]]);
  assert.equal(next.data.next_cursor, null);
});

test("refuses annotations that break the status rules or carry identifiers", async () => {
  const { env } = fakeEnv();
  const refused = [
    { target },
    { target, status: "fixed" },
    { target, status: "fixed", fixed_in: "next" },
    { target, status: "passed", fixed_in: "0.5.0" },
    { target, status: "ignored" },
    { target, note: "install 123e4567-e89b-12d3-a456-426614174000" },
    { target, tags: ["123e4567e89b12d3a456426614174000"] },
    { target: { ...target, feature: "123e4567-e89b-12d3-a456-426614174000" }, note: "x" }
  ];
  for (const args of refused) assert.equal((await callTool(env, "annotate", args)).isError, true, JSON.stringify(args));
  assert.deepEqual((await callTool(env, "annotations", {})).data.rows, []);
  const sha = await callTool(env, "annotate", { target, note: "fixed by 4dc7043d73dfffe621861e517b3164e4ae4b9100" });
  assert.equal(sha.isError, false, sha.text);
});

test("orders semantic versions including prereleases", () => {
  assert.equal(compareVersions("0.10.0", "0.9.9"), 1);
  assert.equal(compareVersions("1.0.0-rc.1", "1.0.0"), -1);
  assert.equal(compareVersions("1.0.0-rc.2", "1.0.0-rc.10"), -1);
  assert.equal(compareVersions("v1.2.3+build", "1.2.3"), 0);
  assert.equal(compareVersions("dev", "1.0.0"), undefined);
});
