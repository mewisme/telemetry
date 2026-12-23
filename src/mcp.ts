import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import { describe, events, FIELD_NAMES, ISSUE_STATUSES, METRIC_NAMES, OPERATORS, query } from "./analytics.ts";
import { annotate, listAnnotations, STATUSES } from "./annotations.ts";
import { enableServices, PRODUCT_PATTERN, productFlags, SERVICES } from "./manifest.ts";
import { sanitize, ToolError, UNTRUSTED_NOTICE } from "./output.ts";

const product = z.string().regex(PRODUCT_PATTERN);
const limit = z.number().int().min(1).max(200).optional();
const cursor = z.string().max(500).optional();
const time = z.string().max(40);
const text = z.string().max(128);
const value = z.union([text, z.boolean()]);
const filters = z.array(z.strictObject({
  field: z.enum(FIELD_NAMES),
  op: z.enum(OPERATORS),
  value: z.union([value, z.array(value).min(1).max(50)])
})).max(10).optional();
const target = z.strictObject({ product, name: text.min(1), feature: text.optional(), error_code: text.optional() });

async function result(work: () => Promise<object>) {
  try {
    return { content: [{ type: "text" as const, text: JSON.stringify({ notice: UNTRUSTED_NOTICE, ...await work() }) }] };
  } catch (error) {
    // Observability is off, so the caller is the only place a failure can surface.
    const message = error instanceof Error ? error.message : String(error);
    return { content: [{ type: "text" as const, text: error instanceof ToolError ? message : `request failed: ${message}` }], isError: true };
  }
}

function createServer(env: Env) {
  const server = new McpServer({ name: "mew_telemetry", version: "0.2.0" });
  const readOnly = { readOnlyHint: true };

  server.registerTool("describe", {
    description: "Products, queryable fields, operators, metrics, limits and the event names seen in the retention window.",
    inputSchema: z.strictObject({ product: product.optional() }),
    annotations: readOnly
  }, input => result(() => describe(env, input)));

  server.registerTool("query", {
    description: "Aggregate telemetry events. With include_status or status it returns failing issues (product, name, feature, error_code) joined with their annotation status, including computed regressed.",
    inputSchema: z.strictObject({
      product: product.optional(),
      since: time,
      until: time.optional(),
      filters,
      group_by: z.array(z.enum(FIELD_NAMES)).max(4).optional(),
      metrics: z.array(z.enum(METRIC_NAMES)).min(1).optional(),
      bucket: z.enum(["day", "week"]).optional(),
      order_by: z.strictObject({ by: z.enum([...FIELD_NAMES, ...METRIC_NAMES, "bucket"]), direction: z.enum(["asc", "desc"]).optional() }).optional(),
      include_status: z.boolean().optional(),
      status: z.array(z.enum(ISSUE_STATUSES)).min(1).optional(),
      limit,
      cursor
    }),
    annotations: readOnly
  }, input => result(() => query(env, input)));

  server.registerTool("events", {
    description: "Raw events of one product, newest first. Filter by anonymous_id for one install.",
    inputSchema: z.strictObject({ product, since: time, until: time.optional(), filters, limit, cursor }),
    annotations: readOnly
  }, input => result(() => events(env, input)));

  server.registerTool("annotate", {
    description: "Append the same status, tags or note to one or more issues. fixed_in is required for fixed and passed; a note is required for passed (how it was verified) and ignored. Set status new to reopen.",
    inputSchema: z.strictObject({
      targets: z.array(target).min(1).max(50),
      status: z.enum(STATUSES).optional(),
      fixed_in: z.string().max(64).optional(),
      commit: z.string().max(40).optional(),
      tags: z.array(z.string().min(1).max(32)).max(10).optional(),
      note: z.string().min(1).max(1000).optional()
    }),
    annotations: { readOnlyHint: false, destructiveHint: false }
  }, input => result(() => annotate(env, input)));

  server.registerTool("annotations", {
    description: "Annotation history, newest first, including issues with no events left in the retention window.",
    inputSchema: z.strictObject({ product: product.optional(), target: target.optional(), status: z.enum(STATUSES).optional(), since: time.optional(), limit, cursor }),
    annotations: readOnly
  }, input => result(() => listAnnotations(env, input)));

  server.registerTool("add_product", {
    description: "Allow a product to send data: enables the given services in the shared manifest. It cannot disable or remove anything. Only call it when the user asks for a new product.",
    inputSchema: z.strictObject({ product, services: z.array(z.enum(SERVICES)).min(1).max(SERVICES.length) }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true }
  }, input => result(async () => {
    const { added, manifest } = await enableServices(env.PRODUCTS, input.product, input.services);
    const paths = { telemetry: "events", diagnostics: "reports" };
    return {
      added,
      products: sanitize(productFlags(manifest)),
      // Each path is served by that service's own domain.
      endpoints: Object.fromEntries(input.services.map(service => [service, `POST /v1/products/${input.product}/${paths[service]}`])),
      propagation: "Both services apply a change within about two minutes."
    };
  }));

  return server;
}

export function serveMcp(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  return createMcpHandler(() => createServer(env), {
    allowedHostnames: [env.MCP_HOSTNAME],
    allowedOriginHostnames: [env.MCP_HOSTNAME],
    corsOptions: false
  })(request, env, ctx);
}
