import { z } from "zod";
import { ToolError } from "./output.ts";

export const PRODUCT_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;

export const SERVICES = ["telemetry", "diagnostics"] as const;
export type Service = (typeof SERVICES)[number];

const SECTION = z.object({ enabled: z.boolean() }).optional();

// Unknown keys are ignored: settings of the other service must not break ingestion.
const MANIFEST = z.object({
  schema: z.literal(1),
  products: z.record(z.string(), z.object({ telemetry: SECTION, diagnostics: SECTION.catch(undefined) }))
});

// For writing: as strict as both readers together, and keeps every key it does not know.
const STORED_SECTION = z.looseObject({ enabled: z.boolean() }).optional();
const STORED = z.looseObject({
  schema: z.literal(1),
  products: z.record(z.string(), z.looseObject({ telemetry: STORED_SECTION, diagnostics: STORED_SECTION }))
});

export type Manifest = z.infer<typeof MANIFEST>;

const MANIFEST_KEY = "products";
const CACHE_MS = 60_000;

type Cache = { manifest?: Manifest; checkedAt: number };

// Per isolate and per namespace binding.
const caches = new WeakMap<KVNamespace, Cache>();

/** Returns the last valid product manifest, or undefined if none was ever readable. */
export async function loadManifest(namespace: KVNamespace, now = Date.now()): Promise<Manifest | undefined> {
  let cache = caches.get(namespace);
  if (!cache) caches.set(namespace, cache = { checkedAt: 0 });
  if (cache.manifest && now - cache.checkedAt < CACHE_MS) return cache.manifest;
  cache.checkedAt = now;
  try {
    const text = await namespace.get(MANIFEST_KEY, { cacheTtl: 60 });
    if (text !== null) cache.manifest = MANIFEST.parse(JSON.parse(text));
  } catch {
    // KV read, JSON or shape failure: keep serving the last good copy.
  }
  return cache.manifest;
}

export function serviceEnabled(manifest: Manifest, product: string, service: Service): boolean {
  return Object.hasOwn(manifest.products, product) && manifest.products[product]?.[service]?.enabled === true;
}

export function telemetryEnabled(manifest: Manifest, product: string): boolean {
  return serviceEnabled(manifest, product, "telemetry");
}

/** Which services each product may send to. */
export function productFlags(manifest: Manifest): Record<string, Record<Service, boolean>> {
  return Object.fromEntries(Object.keys(manifest.products).map(product => [
    product,
    { telemetry: serviceEnabled(manifest, product, "telemetry"), diagnostics: serviceEnabled(manifest, product, "diagnostics") }
  ]));
}

/**
 * Turns services on for a product and never turns anything off. A service switched off by hand
 * stays off. KV has no compare-and-swap: two writes within a minute can lose one of them.
 */
export async function enableServices(namespace: KVNamespace, product: string, services: readonly Service[]) {
  const text = await namespace.get(MANIFEST_KEY);
  let stored: z.infer<typeof STORED>;
  try {
    stored = STORED.parse(JSON.parse(text ?? ""));
  } catch {
    throw new ToolError("the stored manifest is missing or invalid; fix it with pnpm manifest:push");
  }
  const entry = Object.hasOwn(stored.products, product) ? stored.products[product] : {};
  const disabled = services.filter(service => entry[service]?.enabled === false);
  if (disabled.length > 0) throw new ToolError(`${disabled.join(", ")} was disabled by hand for ${product}; enable it in the manifest yourself`);
  const added = [...new Set(services)].filter(service => entry[service] === undefined);
  if (added.length > 0) {
    stored.products[product] = { ...entry, ...Object.fromEntries(added.map(service => [service, { enabled: true }])) };
    await namespace.put(MANIFEST_KEY, JSON.stringify(stored, null, 2));
    caches.set(namespace, { manifest: MANIFEST.parse(stored), checkedAt: Date.now() });
  }
  return { added, manifest: MANIFEST.parse(stored) };
}
