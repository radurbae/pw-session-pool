# @pw-session-pool/queue

A BullMQ queue and worker for the browser profiles of
[`@pw-session-pool/core`](https://www.npmjs.com/package/@pw-session-pool/core). Part of
[pw-session-pool](https://github.com/radurbae/pw-session-pool).

- **One job per profile at a time**, however many workers run: a Redis lock per profile, on top of
  the lease that core keeps in SQLite.
- **Waiting costs no retry.** A job whose profile is busy, or whose proxy is cooling down, goes back
  to the queue without using an attempt.
- **Graceful shutdown.** On `SIGTERM` a worker lets running sessions finish and saves them.

## Install

Requires Node.js 22 or later and Redis 7 with `maxmemory-policy noeviction`.

```sh
npm install @pw-session-pool/queue @pw-session-pool/core playwright
npx playwright install chromium-headless-shell
```

On Linux, add `--with-deps` to the second command to install the system libraries Chromium needs.

## Usage

A worker, with one handler per job type:

```ts
import { BrowserPool, CryptoVault, ProxyManager, SqliteProfileStore } from "@pw-session-pool/core";
import { createRedisConnection, onShutdownSignal, SessionWorker } from "@pw-session-pool/queue";

const vault = new CryptoVault({ masterKey: process.env.VAULT_MASTER_KEY ?? "" });
const store = new SqliteProfileStore({ path: "/var/lib/my-app/pool.sqlite", vault });
const browserPool = new BrowserPool({ store, proxyManager: new ProxyManager({ store }) });
const redis = createRedisConnection("redis://127.0.0.1:6379");

const worker = new SessionWorker({
  redis,
  store,
  browserPool,
  handlers: {
    "read-title": async ({ page }) => {
      await page.goto("https://example.com");
      return { title: await page.title() };
    },
  },
});

onShutdownSignal(async () => {
  await worker.shutdown();
  redis.disconnect();
  await store.close();
});

await worker.start();
```

Add jobs from any process that reaches the same Redis. `profileId` is the id of a profile created
with `store.createProfile()`:

```ts
import { createRedisConnection, SessionQueue } from "@pw-session-pool/queue";

const redis = createRedisConnection("redis://127.0.0.1:6379");
const queue = new SessionQueue({ redis });

const { id } = await queue.enqueue({ profileId, jobType: "read-title" });
const job = await queue.getJob(id); // state, attempts, result or error
```

## Good to know

- All workers open the same SQLite file, so they run on one machine.
- Every worker of a queue must have a handler for every job type in it. Give other kinds of workers
  their own `queueName`.
- Payloads and return values are stored in Redis as plain JSON. Keep passwords, tokens and cookies
  out of them, and validate payloads in the handler, for example with `parseJob()`.
- While Redis is down, calls wait until it is back. In an HTTP server, connect with
  `createRedisConnection(url, { failFast: true })` to get `QUEUE_UNAVAILABLE` at once instead.
- A job waits for its proxy at most 8 times, then fails for good. Change that with
  `maxProxyDeferrals`.
- Give a stopping worker about 70 seconds before you kill it.

The main README explains
[what happens after each error](https://github.com/radurbae/pw-session-pool#writing-job-handlers) and
[how to run workers under systemd or Docker](https://github.com/radurbae/pw-session-pool#on-a-linux-vps).
A [worker ready to deploy](https://github.com/radurbae/pw-session-pool/tree/main/examples/stateful-worker)
is in the repository.

## License

[MIT](https://github.com/radurbae/pw-session-pool/blob/main/LICENSE)
