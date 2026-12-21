// A process with one running session that receives a signal. It installs the handler a real
// worker would, and never calls process.exit, so a leaked handle would keep it alive.
import { execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { BrowserPool, CryptoVault, ProxyManager, SqliteProfileStore } from "../../src/index.js";

const [path = "", masterKey = "", profileId = "", siteUrl = ""] = process.argv.slice(2);
const store = new SqliteProfileStore({ path, vault: new CryptoVault({ masterKey }) });
const pool = new BrowserPool({ store, proxyManager: new ProxyManager({ store }) });
const report = (event: object) => process.stdout.write(`${JSON.stringify(event)}\n`);

const onSignal = async () => {
  report({ event: "signal" });
  await pool.close();
  await store.close();
};
process.once("SIGTERM", onSignal);
process.once("SIGINT", onSignal);

await pool.withProfileSession(profileId, async ({ page }) => {
  await page.goto(`${siteUrl}/start`);
  const children = execFileSync("pgrep", ["-P", String(process.pid)], { encoding: "utf8" });
  report({ event: "ready", browserPids: children.trim().split("\n").map(Number) });
  await sleep(700);
  await page.goto(`${siteUrl}/finish`);
});
report({ event: "session-finished" });
