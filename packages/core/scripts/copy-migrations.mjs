// tsc only emits TypeScript output. The store reads its .sql migrations at runtime
// relative to the compiled module, so they have to be copied next to it.
import { cpSync, existsSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const source = resolve(packageRoot, "src/storage/migrations");
const target = resolve(packageRoot, "dist/storage/migrations");

if (existsSync(source)) {
  cpSync(source, target, { recursive: true });
  console.log(`copied ${readdirSync(target).length} migration(s) to dist/storage/migrations`);
}
