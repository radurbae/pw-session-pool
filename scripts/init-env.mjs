// Creates .env from .env.example, with new random keys and an absolute database path.
// Never overwrites an existing .env, whose vault key may be the only way to read saved sessions.
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const target = join(root, ".env");
const values = {
  DATABASE_PATH: join(root, "data", "pool.sqlite"),
  VAULT_MASTER_KEY: randomBytes(32).toString("hex"),
  API_KEY: randomBytes(32).toString("hex"),
};
const text = readFileSync(join(root, ".env.example"), "utf8").replace(
  /^(DATABASE_PATH|VAULT_MASTER_KEY|API_KEY)=$/gm,
  (_line, name) => `${name}=${values[name]}`,
);

try {
  // Readable by the owner only: the file holds the keys.
  writeFileSync(target, text, { flag: "wx", mode: 0o600 });
} catch (error) {
  if (error?.code !== "EEXIST") throw error;
  console.error(`${target} exists already and was left unchanged.`);
  process.exit(1);
}
console.log(`Created ${target} with a new VAULT_MASTER_KEY and API_KEY.`);
console.log("Keep a copy of VAULT_MASTER_KEY somewhere safe: saved sessions cannot be read without it.");
