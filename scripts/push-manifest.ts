// Writes products.json to KV. The stored manifest is the source of truth once it exists, because
// add_product writes to it, so replacing it needs --force.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/** Runs a cf command and returns its standard output; throws when the command fails. */
export type Cf = (args: string[]) => string;

export function pushManifest(args: string[], cf: Cf): void {
  const target = args.filter(arg => arg !== "--force");
  if (target.length === args.length) {
    const keys = JSON.parse(cf(["kv", "keys", "list", "--prefix", "products", ...target])) as { name: string }[];
    if (keys.some(key => key.name === "products")) {
      throw new Error("A manifest is already stored and may hold products added over MCP. Merge it into products.json, then push with --force.");
    }
  }
  cf(["kv", "keys", "put", "products", "--file", "products.json", ...target]);
}

if (import.meta.main) {
  const root = new URL("../", import.meta.url);
  const binary = fileURLToPath(new URL("node_modules/cf/bin/cf", root));
  try {
    pushManifest(process.argv.slice(2), args => execFileSync(process.execPath, [binary, ...args], { cwd: root, encoding: "utf8", stdio: ["inherit", "pipe", "inherit"] }));
    console.log("Manifest stored.");
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
