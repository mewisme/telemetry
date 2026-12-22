import { issueStates, issueStatus, signature, STATUSES, type IssueStatus } from "./annotations.ts";
import { REJECTED_EVENT } from "./ingest.ts";
import { loadManifest, telemetryEnabled } from "./manifest.ts";
import { capRows, decodeCursor, encodeCursor, sanitize, ToolError } from "./output.ts";

const DATASET = "events.analyticsEngine.telemetry_events";
export const RETENTION_DAYS = 90;
const MAX_LIMIT = 200;
const MAX_ISSUE_GROUPS = 1000;
const MAX_ISSUE_VERSIONS = 5000;

/** Queryable field -> column. Positions match writeEvent in ingest.ts. */
export const FIELDS = {
  product: "blob1",
  name: "blob2",
  version: "blob3",
  os: "blob4",
  arch: "blob5",
  interface: "blob6",
  command: "blob7",
  feature: "blob8",
  error_code: "blob9",
  channel: "blob10",
  os_version: "blob11",
  runtime_version: "blob12",
  session_id: "blob13",
  report_id: "blob14",
  occurred_at: "blob15",
  anonymous_id: "index1",
  success: "double3"
} as const;
export type Field = keyof typeof FIELDS;
export const FIELD_NAMES = Object.keys(FIELDS) as [Field, ...Field[]];

const METRICS = {
  count: "COUNT()",
  installs: "count(DISTINCT index1)",
  first_seen: "APPROX_MIN(timestamp)",
  last_seen: "APPROX_MAX(timestamp)",
  // Rows older than has_duration (double4 = 0) stored 0 for "absent".
  duration_avg: "avgIf(double2, double4 = 1 OR (double4 = 0 AND double2 > 0))"
} as const;
export type Metric = keyof typeof METRICS;
export const METRIC_NAMES = Object.keys(METRICS) as [Metric, ...Metric[]];

export const OPERATORS = ["eq", "neq", "in", "prefix"] as const;
export const ISSUE_STATUSES = [...STATUSES, "regressed"] as const;
const SIGNATURE_FIELDS: Field[] = ["product", "name", "feature", "error_code"];

export type Filter = { field: Field; op: (typeof OPERATORS)[number]; value: string | boolean | (string | boolean)[] };

export type QueryInput = {
  product?: string;
  since: string;
  until?: string;
  filters?: Filter[];
  group_by?: Field[];
  metrics?: Metric[];
  bucket?: "day" | "week";
  order_by?: { by: Field | Metric | "bucket"; direction?: "asc" | "desc" };
  include_status?: boolean;
  status?: IssueStatus[];
  limit?: number;
  cursor?: string;
};

export type EventsInput = { product: string; since: string; until?: string; filters?: Filter[]; limit?: number; cursor?: string };

type Row = Record<string, unknown>;

const rfc3339 = (time: number) => new Date(time).toISOString().replace(/\.\d{3}Z$/, "Z");

function parseTime(value: string, label: string): number {
  const time = /(Z|[+-]\d{2}:\d{2})$/.test(value) || /^\d{4}-\d{2}-\d{2}$/.test(value) ? Date.parse(value) : Number.NaN;
  if (Number.isNaN(time)) throw new ToolError(`${label} must be an RFC 3339 timestamp or a date`);
  return time;
}

/** `since` is clamped to the retention window; `until` is pinned so that pages stay stable. */
function window(input: { since: string; until?: string }, cursor: Row | undefined, now: number) {
  const since = typeof cursor?.since === "string" ? cursor.since : input.since;
  const until = typeof cursor?.until === "string" ? cursor.until : input.until;
  return {
    since: rfc3339(Math.max(parseTime(since, "since"), now - RETENTION_DAYS * 86_400_000)),
    until: rfc3339(until === undefined ? now : parseTime(until, "until"))
  };
}

function whereClause(range: { since: string; until: string }, product: string | undefined, filters: Filter[], failingOnly = false) {
  const params: Record<string, string | number> = { since: range.since, until: range.until };
  const clauses = ["timestamp >= $since", "timestamp <= $until"];
  let next = 0;
  const bind = (value: string | number) => {
    const name = `p${next++}`;
    params[name] = value;
    return `$${name}`;
  };
  if (product !== undefined) clauses.push(`blob1 = ${bind(product)}`);
  for (const { field, op, value } of filters) {
    if (!Object.hasOwn(FIELDS, field)) throw new ToolError(`unknown field ${field}`);
    const column = FIELDS[field];
    const values = Array.isArray(value) ? value : [value];
    if ((op === "in") !== Array.isArray(value) || values.length === 0) throw new ToolError(`operator ${op} on ${field} takes ${op === "in" ? "a non-empty list" : "a single value"}`);
    const bound = values.map(item => {
      if (field === "success") {
        if (typeof item !== "boolean" || op === "prefix") throw new ToolError("success takes a boolean with eq, neq or in");
        return bind(item ? 1 : 0);
      }
      if (typeof item !== "string") throw new ToolError(`${field} takes a string`);
      return bind(item);
    });
    if (op === "in") clauses.push(`${column} IN (${bound.join(", ")})`);
    // startsWith returns UInt8, which the planner does not combine with boolean conditions.
    else if (op === "prefix") clauses.push(`startsWith(${column}, ${bound[0]}) = 1`);
    else clauses.push(`${column} ${op === "eq" ? "=" : "!="} ${bound[0]}`);
  }
  if (failingOnly) clauses.push("double3 = 0");
  // Rejected-batch counters only appear when asked for by name.
  if (!filters.some(filter => filter.field === "name")) clauses.push(`blob2 != '${REJECTED_EVENT}'`);
  return { where: clauses.join(" AND "), params };
}

/** success is stored as 1, 0 or -1 (not reported). */
const outputValue = (field: Field, value: unknown) => field === "success" ? (Number(value) === -1 ? null : Number(value) === 1) : value;

const run = async (env: Env, query: string, params: Record<string, string | number>) => (await env.ANALYTICS_SQL.query({ query, params })).data;

export async function query(env: Env, input: QueryInput, now = Date.now()) {
  if (input.include_status || input.status) return queryIssues(env, input, now);
  const cursor = input.cursor === undefined ? undefined : decodeCursor(input.cursor);
  const range = window(input, cursor, now);
  const offset = Number(cursor?.offset ?? 0) || 0;
  const limit = Math.min(input.limit ?? 50, MAX_LIMIT);
  const groups = [...new Set(input.group_by ?? [])];
  const metrics: Metric[] = input.metrics?.length ? [...new Set(input.metrics)] : ["count"];
  const { where, params } = whereClause(range, input.product, input.filters ?? []);

  const columns = [
    ...(input.bucket ? [`${input.bucket === "day" ? "toStartOfDay" : "toStartOfWeek"}(timestamp) AS bucket`] : []),
    // Grouped columns keep their names: ORDER BY on an aliased one fails in the planner.
    ...groups.map(field => FIELDS[field]),
    ...metrics.map(metric => `${METRICS[metric]} AS ${metric}`)
  ];
  const grouping = [...(input.bucket ? ["bucket"] : []), ...groups.map(field => FIELDS[field])];
  const { by, direction } = input.order_by ?? (input.bucket ? { by: "bucket" as const, direction: "asc" as const } : { by: metrics[0], direction: "desc" as const });
  let order: string;
  if (by === "bucket" && input.bucket) order = "bucket";
  else if (metrics.includes(by as Metric)) order = by;
  else if (groups.includes(by as Field)) order = FIELDS[by as Field];
  else throw new ToolError("order_by must name a selected metric, group_by field or bucket");

  const data = await run(env,
    `SELECT ${columns.join(", ")} FROM ${DATASET} WHERE ${where}${grouping.length ? ` GROUP BY ${grouping.join(", ")}` : ""} ORDER BY ${order} ${direction === "asc" ? "ASC" : "DESC"} LIMIT ${limit + 1} OFFSET ${offset}`,
    params);
  const rows = capRows(data.slice(0, limit).map(row => Object.fromEntries([
    ...(input.bucket ? [["bucket", row.bucket]] : []),
    ...groups.map(field => [field, outputValue(field, row[FIELDS[field]])]),
    // Counts may arrive as strings (64-bit integers); timestamps stay text.
    ...metrics.map(metric => [metric, metric === "first_seen" || metric === "last_seen" || row[metric] === null ? row[metric] : Number(row[metric])])
  ])));
  return { ...range, rows, next_cursor: rows.length < data.length ? encodeCursor({ ...range, offset: offset + rows.length }) : null };
}

/** Failing events grouped by signature and joined with annotation status. */
async function queryIssues(env: Env, input: QueryInput, now: number) {
  if (input.bucket || input.order_by || input.group_by?.some(field => !SIGNATURE_FIELDS.includes(field))) {
    throw new ToolError("include_status/status groups by product, name, feature, error_code and does not take bucket or order_by");
  }
  const cursor = input.cursor === undefined ? undefined : decodeCursor(input.cursor);
  const range = window(input, cursor, now);
  const offset = Number(cursor?.offset ?? 0) || 0;
  const limit = Math.min(input.limit ?? 50, MAX_LIMIT);
  const { where, params } = whereClause(range, input.product, input.filters ?? [], true);
  const sig = "blob1 AS g0, blob2 AS g1, blob8 AS g2, blob9 AS g3";

  const [issues, versions, states] = await Promise.all([
    run(env, `SELECT ${sig}, COUNT() AS count, count(DISTINCT index1) AS installs, APPROX_MIN(timestamp) AS first_seen, APPROX_MAX(timestamp) AS last_seen, argMax(index1, timestamp) AS latest_install_id FROM ${DATASET} WHERE ${where} GROUP BY g0, g1, g2, g3 ORDER BY count DESC LIMIT ${MAX_ISSUE_GROUPS}`, params),
    run(env, `SELECT ${sig}, blob3 AS version, COUNT() AS count FROM ${DATASET} WHERE ${where} GROUP BY g0, g1, g2, g3, version ORDER BY count DESC LIMIT ${MAX_ISSUE_VERSIONS}`, params),
    issueStates(env, input.product)
  ]);

  const key = (row: Row) => signature(String(row.g0), String(row.g1), String(row.g2), String(row.g3));
  const versionsByIssue = new Map<string, string[]>();
  for (const row of versions) {
    const list = versionsByIssue.get(key(row));
    if (list) list.push(String(row.version));
    else versionsByIssue.set(key(row), [String(row.version)]);
  }

  let ignored = 0;
  const matched = issues.flatMap(row => {
    const state = states.get(key(row));
    const seen = versionsByIssue.get(key(row)) ?? [];
    const status = issueStatus(state, seen);
    if (status === "ignored") ignored++;
    if (input.status && !input.status.includes(status)) return [];
    return [{
      product: row.g0, name: row.g1, feature: row.g2, error_code: row.g3,
      count: Number(row.count), installs: Number(row.installs), first_seen: row.first_seen, last_seen: row.last_seen,
      versions: seen.filter(Boolean), latest_install_id: row.latest_install_id,
      status, fixed_in: state?.fixed_in ?? null, commit: state?.commit ?? null, note: state?.note ?? null
    }];
  });
  const rows = capRows(matched.slice(offset, offset + limit));
  return {
    ...range,
    rows,
    ignored_count: ignored,
    truncated: issues.length === MAX_ISSUE_GROUPS || versions.length === MAX_ISSUE_VERSIONS,
    next_cursor: offset + rows.length < matched.length ? encodeCursor({ ...range, offset: offset + rows.length }) : null
  };
}

export async function events(env: Env, input: EventsInput, now = Date.now()) {
  const cursor = input.cursor === undefined ? undefined : decodeCursor(input.cursor);
  const range = window(input, cursor, now);
  const offset = Number(cursor?.offset ?? 0) || 0;
  const limit = Math.min(input.limit ?? 50, MAX_LIMIT);
  const { where, params } = whereClause(range, input.product, input.filters ?? []);
  const columns = FIELD_NAMES.map(field => `${FIELDS[field]} AS f_${field}`);
  const data = await run(env,
    `SELECT timestamp, ${columns.join(", ")}, double2 AS duration_ms, double4 AS has_duration FROM ${DATASET} WHERE ${where} ORDER BY timestamp DESC LIMIT ${limit + 1} OFFSET ${offset}`,
    params);
  const rows = capRows(data.slice(0, limit).map(row => {
    const event: Row = { timestamp: row.timestamp };
    for (const field of FIELD_NAMES) {
      const value = outputValue(field, row[`f_${field}`]);
      if (value !== "" && value !== null) event[field] = value;
    }
    const hasDuration = Number(row.has_duration);
    if (hasDuration === 1 || (hasDuration === 0 && Number(row.duration_ms) > 0)) event.duration_ms = Number(row.duration_ms);
    return event;
  }));
  return { ...range, rows, next_cursor: rows.length < data.length ? encodeCursor({ ...range, offset: offset + rows.length }) : null };
}

export async function describe(env: Env, input: { product?: string }, now = Date.now()) {
  const manifest = await loadManifest(env.PRODUCTS);
  const range = window({ since: rfc3339(now - RETENTION_DAYS * 86_400_000) }, undefined, now);
  const { where, params } = whereClause(range, input.product, []);
  const seen = await run(env, `SELECT blob1 AS g0, blob2 AS g1, COUNT() AS count, APPROX_MIN(timestamp) AS first_seen, APPROX_MAX(timestamp) AS last_seen FROM ${DATASET} WHERE ${where} GROUP BY g0, g1 ORDER BY count DESC LIMIT 500`, params);
  return {
    products: manifest ? Object.keys(manifest.products).filter(product => telemetryEnabled(manifest, product)) : null,
    fields: FIELD_NAMES,
    operators: OPERATORS,
    metrics: METRIC_NAMES,
    statuses: ISSUE_STATUSES,
    limits: { retention_days: RETENTION_DAYS, rows: MAX_LIMIT, group_by: 4, filters: 10 },
    notes: [
      "Counts are sampled estimates and clients are anonymous, so they can be forged.",
      "Failures are events with success=false. include_status/status returns failing issues only.",
      `Rejected batches are counted as name=${REJECTED_EVENT} with error_code=reason; filter by that name to see them.`,
      "timestamp is ingest time; occurred_at is the client's clock when it sent one."
    ],
    events: sanitize(seen.map(({ g0, g1, count, ...times }) => ({ product: g0, name: g1, count: Number(count), ...times })))
  };
}
