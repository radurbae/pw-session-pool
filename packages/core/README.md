# @pw-session-pool/core

Stateful Playwright browser profiles, each with its own encrypted session and proxy. This is the
library behind [pw-session-pool](https://github.com/radurbae/pw-session-pool). Use it on its own
within your processes, or add
[`@pw-session-pool/queue`](https://www.npmjs.com/package/@pw-session-pool/queue) to run jobs from
a Redis queue.

- **`SqliteProfileStore`** keeps profiles, proxies, sessions and the run history in one SQLite
  file. Several processes on one machine can share it.
- **`CryptoVault`** encrypts every saved session and proxy credential with AES-256-GCM, bound to
  the row it belongs to. Keys can be rotated.
- **`ProxyManager`** binds each profile to one proxy, takes failing proxies out of rotation, and
  fails closed: a profile that requires a proxy never connects directly.
- **`BrowserPool`** runs your code in isolated contexts, one session per profile at a time. It
  limits open contexts, replaces browsers before they bloat, and closes every context.
- **`redactSecrets`** removes credentials from log lines and error messages.

## Install

Requires Node.js 22 or later.

```sh
npm install @pw-session-pool/core playwright
npx playwright install chromium-headless-shell
```

On Linux, add `--with-deps` to the second command to install the system libraries Chromium needs.
pnpm 10 blocks install scripts by default, so allow the one of `better-sqlite3` with
`pnpm approve-builds`.

## Usage

Create a key once with `openssl rand -hex 32`, and pass it as `VAULT_MASTER_KEY`. Without it, saved
sessions cannot be decrypted.

```ts
import { BrowserPool, CryptoVault, ProxyManager, SqliteProfileStore } from "@pw-session-pool/core";

const vault = new CryptoVault({ masterKey: process.env.VAULT_MASTER_KEY ?? "" });
const store = new SqliteProfileStore({ path: "/var/lib/my-app/pool.sqlite", vault });
const proxyManager = new ProxyManager({ store });
const pool = new BrowserPool({ store, proxyManager, maxConcurrentContexts: 4 });

// Connects directly. Leave out `requireProxy` for a profile that must have a proxy.
const profile = await store.createProfile({ label: "account 1", requireProxy: false });

const { result } = await pool.withProfileSession(profile.id, async ({ page }) => {
  await page.goto("https://example.com");
  return page.title();
});
console.log(result);

await pool.close();
await store.close();
```

When the function returns, the profile's cookies, localStorage and IndexedDB are encrypted and
saved, and its next session starts with them. If it throws, the saved session stays as it was.

To use a proxy, add it to the store and bind the profile to it:

```ts
import { parseProxyUrl } from "@pw-session-pool/core";

const proxy = await store.createProxy(parseProxyUrl("http://user:pass@proxy.example.com:8000"));
await store.createProfile({ label: "account 2", proxyId: proxy.id });
```

## Good to know

- Playwright cannot copy `Blob` and `CryptoKey` values from IndexedDB, so they come back empty. Pass
  `includeIndexedDB: false` to `BrowserPool` for sites that depend on them.
- Chromium's sandbox is off by default, as in Playwright. Turn it on with
  `engine: new PlaywrightAdapter({ launchOptions: { chromiumSandbox: true } })`.
- Errors carry a `code`, such as `PROXY_UNAVAILABLE` or `PROFILE_LOCKED`. `hasErrorCode()` checks it.

The [main README](https://github.com/radurbae/pw-session-pool#readme) covers the circuit breaker,
[security and key rotation](https://github.com/radurbae/pw-session-pool#security),
[memory tuning](https://github.com/radurbae/pw-session-pool#tuning-memory-on-a-16-gb-vps) and
[other browser engines](https://github.com/radurbae/pw-session-pool#browser-engines-patchright-and-camoufox).

## License

[MIT](https://github.com/radurbae/pw-session-pool/blob/main/LICENSE)
