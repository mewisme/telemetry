import { capRows, decodeCursor, encodeCursor, ToolError } from "./output.ts";

export const STATUSES = ["new", "needs_info", "fixed", "passed", "ignored"] as const;
export type Status = (typeof STATUSES)[number];
export type IssueStatus = Status | "regressed";

export type Target = { product: string; name: string; feature?: string; error_code?: string };

export type AnnotateInput = {
  targets: Target[];
  status?: Status;
  fixed_in?: string;
  commit?: string;
  tags?: string[];
  note?: string;
};

export type IssueState = { status: Status; fixed_in: string | null; commit: string | null; note: string | null };

const UUID_LIKE = /(?<![0-9a-f])[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}(?![0-9a-f])/i;
const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const COMMIT = /^[0-9a-f]{7,40}$/i;

export const signature = (product: string, name: string, feature: string, errorCode: string) => JSON.stringify([product, name, feature, errorCode]);

/** Semantic version precedence; undefined when either side is not a version. */
export function compareVersions(left: string, right: string): number | undefined {
  const a = SEMVER.exec(left);
  const b = SEMVER.exec(right);
  if (!a || !b) return undefined;
  for (let i = 1; i <= 3; i++) {
    const difference = Number(a[i]) - Number(b[i]);
    if (difference !== 0) return Math.sign(difference);
  }
  if (a[4] === b[4]) return 0;
  if (a[4] === undefined) return 1;
  if (b[4] === undefined) return -1;
  const x = a[4].split(".");
  const y = b[4].split(".");
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    if (x[i] === y[i]) continue;
    const xNumber = /^\d+$/.test(x[i]);
    const yNumber = /^\d+$/.test(y[i]);
    if (xNumber && yNumber) return Math.sign(Number(x[i]) - Number(y[i]));
    if (xNumber !== yNumber) return xNumber ? -1 : 1;
    return x[i] < y[i] ? -1 : 1;
  }
  return Math.sign(x.length - y.length);
}

/** `regressed` is computed: a fixed or passed issue failing again at or after its fixed_in version. */
export function issueStatus(state: IssueState | undefined, failingVersions: string[]): IssueStatus {
  if (!state) return "new";
  const fixedIn = state.fixed_in;
  if ((state.status === "fixed" || state.status === "passed") && fixedIn && failingVersions.some(version => (compareVersions(version, fixedIn) ?? -1) >= 0)) return "regressed";
  return state.status;
}

export async function annotate(env: Env, input: AnnotateInput, now = new Date()) {
  const { targets, status, fixed_in, commit, tags, note } = input;
  if (status === undefined && !tags?.length && !note) throw new ToolError("provide status, tags or note");
  if (status === "fixed" || status === "passed") {
    if (!fixed_in || !SEMVER.test(fixed_in)) throw new ToolError(`fixed_in (a semantic version) is required for status ${status}`);
  } else if (fixed_in !== undefined) {
    throw new ToolError("fixed_in is only valid with status fixed or passed");
  }
  if (status === "passed" && !note) throw new ToolError("status passed requires a note stating how it was verified");
  if (status === "ignored" && !note) throw new ToolError("status ignored requires a note");
  if (commit !== undefined && !COMMIT.test(commit)) throw new ToolError("commit must be a hex commit id");
  if ([...targets.flatMap(target => [target.name, target.feature, target.error_code]), note, ...tags ?? []].some(text => text !== undefined && UUID_LIKE.test(text))) {
    throw new ToolError("annotations must not contain UUID-like identifiers");
  }

  // One statement: all issues are annotated or none, within one D1 query.
  const result = await env.DB.prepare(
    `INSERT INTO annotations (product, name, feature, error_code, status, fixed_in, commit_sha, tags, note, actor, created_at)
     SELECT value ->> 'product', value ->> 'name', coalesce(value ->> 'feature', ''), coalesce(value ->> 'error_code', ''), ?, ?, ?, ?, ?, ?, ?
     FROM json_each(?)`
  ).bind(
    status ?? null, fixed_in ?? null, commit ?? null, tags?.length ? JSON.stringify(tags) : null, note ?? null,
    env.ACCESS_TOKEN_NAME, now.toISOString(), JSON.stringify(targets)
  ).run();
  return { annotated: result.meta.changes };
}

/** Latest status-bearing annotation per issue, keyed by signature(). */
export async function issueStates(env: Env, product?: string): Promise<Map<string, IssueState>> {
  const statement = env.DB.prepare(
    `SELECT product, name, feature, error_code, status, fixed_in, commit_sha, note FROM annotations WHERE id IN (
      SELECT MAX(id) FROM annotations WHERE status IS NOT NULL ${product ? "AND product = ?" : ""} GROUP BY product, name, feature, error_code
    )`
  );
  const { results } = await (product ? statement.bind(product) : statement).all<Record<string, string | null>>();
  return new Map(results.map(row => [
    signature(row.product!, row.name!, row.feature!, row.error_code!),
    { status: row.status as Status, fixed_in: row.fixed_in, commit: row.commit_sha, note: row.note }
  ]));
}

export async function listAnnotations(env: Env, input: { product?: string; target?: Target; status?: Status; since?: string; limit?: number; cursor?: string }) {
  const where: string[] = [];
  const values: (string | number)[] = [];
  const add = (clause: string, value: string | number) => {
    where.push(clause);
    values.push(value);
  };
  const product = input.target?.product ?? input.product;
  if (product !== undefined) add("product = ?", product);
  if (input.target) {
    add("name = ?", input.target.name);
    add("feature = ?", input.target.feature ?? "");
    add("error_code = ?", input.target.error_code ?? "");
  }
  if (input.status !== undefined) add("status = ?", input.status);
  if (input.since !== undefined) {
    const since = Date.parse(input.since);
    if (Number.isNaN(since)) throw new ToolError("since must be an RFC 3339 timestamp");
    add("created_at >= ?", new Date(since).toISOString());
  }
  if (input.cursor !== undefined) add("id < ?", Number(decodeCursor(input.cursor).id));

  const limit = input.limit ?? 50;
  const { results } = await env.DB.prepare(
    `SELECT id, product, name, feature, error_code, status, fixed_in, commit_sha, tags, note, actor, created_at FROM annotations ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ${limit + 1}`
  ).bind(...values).all<Record<string, unknown>>();
  const rows = capRows(results.slice(0, limit).map(({ commit_sha, tags, ...row }) => ({ ...row, commit: commit_sha, tags: tags ? JSON.parse(tags as string) as string[] : [] })));
  // Rows are a prefix of results (newest first), so the last kept row is at the same index.
  return { rows, next_cursor: rows.length < results.length ? encodeCursor({ id: results[rows.length - 1].id }) : null };
}
