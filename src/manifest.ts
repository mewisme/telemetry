import { z } from "zod";

export const PRODUCT_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;

// Unknown keys are ignored: settings of the other service must not break ingestion.
const MANIFEST = z.object({
  schema: z.literal(1),
  products: z.record(z.string(), z.object({ telemetry: z.object({ enabled: z.boolean() }).optional() }))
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

export function telemetryEnabled(manifest: Manifest, product: string): boolean {
  return Object.hasOwn(manifest.products, product) && manifest.products[product]?.telemetry?.enabled === true;
}
