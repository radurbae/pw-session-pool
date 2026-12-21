<img src="assets/icon.svg" width="64" height="64" alt="">

# pw-session-pool

A self-hosted orchestrator for hundreds to thousands of stateful Playwright browser profiles on
one ordinary server. Each profile keeps its own cookies, localStorage, IndexedDB, browser
environment and proxy from job to job. It does what paid multi-profile browser services do for automation that
you run yourself.

- **Encrypted session vault.** Every profile's `storageState` (cookies, localStorage and IndexedDB) and
  every proxy credential is encrypted with AES-256-GCM before it reaches SQLite. Each ciphertext is
  bound to its row, so it cannot be copied onto another profile.
- **Fail-closed proxies.** A profile sticks to its proxy. If that proxy is unhealthy or disabled,
  the job waits or fails with `PROXY_UNAVAILABLE` and never falls back to the server's own IP. A
  circuit breaker takes failing proxies out of rotation, and credentials are redacted from logs,
  errors and API responses. WebRTC cannot bypass the proxy either.
- **One job per profile at a time.** A Redis lock plus a lease in SQLite. A job that finds its
  profile busy waits a few seconds and tries again, without using up a retry.
- **Pluggable engines.** Playwright's Chromium by default. patchright and camoufox fit in as well.
- **Built to run 24/7.** A fixed number of browser contexts, browsers replaced before they bloat,
  every context closed on every exit path, and a graceful drain on `SIGTERM` that saves the
  sessions that are still running.

It deliberately leaves out business logic for particular sites, captcha solving and a web
dashboard. You write job handlers, and the control plane is a REST API.

## Contents

- [How it works](#how-it-works)
- [Quickstart](#quickstart)
- [Control plane API](#control-plane-api)
- [Writing job handlers](#writing-job-handlers)
- [Proxies](#proxies)
- [Security](#security)
- [Tuning memory on a 16 GB VPS](#tuning-memory-on-a-16-gb-vps)
- [Browser engines: patchright and camoufox](#browser-engines-patchright-and-camoufox)
- [Signing in with @cf-auto-otp/sdk](#signing-in-with-cf-auto-otpsdk)
- [Operations](#operations)
- [Configuration](#configuration)
- [Development](#development)

## How it works

```mermaid
flowchart LR
  client["Your code, cron or curl"] -- "REST + API key" --> api["Control plane<br/>apps/api"]
  api -- "profiles, proxies, runs" --> db[("SQLite (WAL)<br/>encrypted sessions")]
  api -- "enqueue, job status" --> redis[("Redis 7<br/>BullMQ")]
  redis --> worker["Worker processes<br/>your job handlers"]
  worker --> db
  worker --> browser["Chromium<br/>N isolated contexts"]
  browser -- "each profile's own proxy" --> proxies["Proxies"] --> sites["Sites"]
```

The API and the workers share one SQLite file and one Redis. Profiles, proxies, encrypted
sessions and the history of every run live in SQLite. Redis holds the queue and the profile
locks. A job goes through these steps:

1. `POST /v1/jobs` adds a BullMQ job with a profile id, a job type and a payload.
2. A worker takes the job and locks the profile in Redis (`SET NX PX`, renewed every third of
   its 60 second lifetime). If another job holds the lock, the job is moved back to the delayed
   set with a random wait of 3 to 7 seconds, and the attempt does not count.
3. It leases the profile in SQLite with the same owner token, which also catches a profile that
   is disabled, cooling down or waiting for a new login.
4. It resolves the profile's proxy, and fails closed if that proxy is not usable.
5. It waits for a free context slot, opens a context on a browser that is due for replacement
   after a number of sessions or minutes, and loads the decrypted `storageState` into it.
6. The handler runs with a time limit. Its abort signal fires on timeout, on loss of the lock,
   and when a shutdown stops waiting for it.
7. On success the context's `storageState` is encrypted and, if it changed, saved as the next
   version. On failure the saved session stays as it was.
8. In every case the context is closed, the lease and lock are released, and the run is
   recorded in `session_runs`.

| Package | Contents |
| --- | --- |
| [`packages/core`](packages/core) `@pw-session-pool/core` | SQLite profile store, `CryptoVault`, `ProxyManager`, `BrowserPool`, engine adapters, `redactSecrets`, configuration |
| [`packages/queue`](packages/queue) `@pw-session-pool/queue` | `SessionQueue`, `SessionWorker`, `RedisProfileLock`, signal handling |
| [`apps/api`](apps/api) | The REST control plane, built on Hono and Zod |
| [`examples/stateful-worker`](examples/stateful-worker) | A worker with a custom job handler, ready to deploy |
| [`examples/with-auto-otp`](examples/with-auto-otp) | Sign-in by e-mail code with `@cf-auto-otp/sdk` |

## Quickstart

You need Node.js 22 LTS or later (on the 22 line, 22.18 or later to work in this repository),
pnpm 10 and Redis 7. The repository has a Docker Compose file for Redis.

### Try it

On macOS or Linux:

```sh
git clone <this repository> pw-session-pool && cd pw-session-pool
corepack enable                 # provides pnpm 10, or install it any other way
pnpm install
pnpm browsers:install           # Playwright's headless Chromium
pnpm redis:up                   # Redis 7 in Docker, reachable from this machine only
pnpm demo                       # sessions that outlive the browser and the worker
pnpm demo:otp                   # signing in with codes sent by e-mail
```

Neither demo needs configuration. They create a temporary database and key and remove them at
the end. Without Docker, install Redis 7 any other way (`brew install redis` on macOS) and set
`REDIS_URL` if it does not listen on `redis://127.0.0.1:6379`.

### Run the API and a worker

```sh
pnpm env:init                   # creates .env with a new vault key and API key
pnpm api:dev                    # terminal 1: the API on http://127.0.0.1:8787
pnpm worker:dev                 # terminal 2: the worker from examples/stateful-worker
```

Back up the `VAULT_MASTER_KEY` from `.env` somewhere safe. Saved sessions cannot be decrypted
without it. Then, in a third terminal:

```sh
API_KEY=$(grep '^API_KEY=' .env | cut -d= -f2)
api() { curl -s -H "Authorization: Bearer $API_KEY" -H "content-type: application/json" "$@"; echo; }

api -X POST http://127.0.0.1:8787/v1/proxies -d '{"url": "http://user:pass@proxy.example.com:8000"}'
api -X POST http://127.0.0.1:8787/v1/profiles -d '{"label": "shop account 1", "proxyId": "<proxy id>"}'
api -X POST http://127.0.0.1:8787/v1/jobs \
  -d '{"profileId": "<profile id>", "jobType": "visit", "payload": {"url": "https://example.com"}}'
api http://127.0.0.1:8787/v1/jobs/<job id>
api http://127.0.0.1:8787/v1/metrics
```

Without a proxy at hand, create the profile with `"requireProxy": false` to connect directly.
Every other profile requires a proxy and fails closed without one.

### On a Linux VPS

```sh
# Node.js 22 LTS or later and pnpm 10 installed, Redis 7 running with maxmemory-policy noeviction
pnpm install --frozen-lockfile
pnpm browsers:install --with-deps    # also the system libraries Chromium needs, asks for sudo
pnpm env:init                        # .env readable by its owner only
pnpm build
```

Then run the API and the workers under systemd. The stop settings matter: they give a stopping
worker time to finish and save its sessions, and they keep systemd from killing Chromium before
the worker had the chance to close it properly.

```ini
# /etc/systemd/system/pwsp-worker@.service, started as pwsp-worker@1, pwsp-worker@2, ...
[Unit]
Description=pw-session-pool worker %i
After=network-online.target redis-server.service
Wants=network-online.target

[Service]
User=pwsp
WorkingDirectory=/opt/pw-session-pool
EnvironmentFile=/opt/pw-session-pool/.env
ExecStart=/usr/bin/node examples/stateful-worker/dist/worker.js
# SIGTERM to the worker only, so that it closes Chromium itself. Whatever is left gets SIGKILL.
KillMode=mixed
# Longer than the worker's own limit: SHUTDOWN_TIMEOUT_MS plus 37 seconds.
TimeoutStopSec=70
Restart=on-failure
RestartSec=5
MemoryMax=4G
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
```

The API's unit is the same with `ExecStart=/usr/bin/node apps/api/dist/index.js`, without
`MemoryMax`. It listens on `127.0.0.1` unless `API_HOST` says otherwise. Put a reverse proxy with
TLS in front of it before you make it reachable from elsewhere.

In Docker, give containers `stop_grace_period: 70s` (Docker's default is 10 seconds),
`init: true`, and `shm_size: 1gb` or `ipc: host`, because Chromium needs more shared memory than
the 64 MB a container gets by default.

## Control plane API

Every endpoint except `GET /v1/health` requires the API key, as `Authorization: Bearer <key>` or
as `X-API-Key: <key>`. The key is compared in constant time, through SHA-256 digests.

Requests and responses are JSON. Unknown fields and query parameters are rejected rather than
ignored, so a misspelled option cannot pass unnoticed. Times are Unix epoch seconds. Responses
are never cached (`Cache-Control: no-store`) and request bodies are limited to 1 MiB. No response
contains `state_enc`, `password_enc`, a proxy password or any cookie.

| Method | Endpoint | Purpose |
| --- | --- | --- |
| GET | `/v1/health` | Whether the API, SQLite and Redis are up: 200 or 503. Public, and without details. |
| GET | `/v1/metrics` | Open contexts, waiting sessions, browsers, memory, profiles and proxies by status, queue depth, one entry per live worker |
| POST | `/v1/proxies` | Add a proxy: `{"url": "http://user:pass@host:port"}` or `{"protocol", "host", "port", "username", "password"}`, plus `label` and `poolTag`. The credentials are encrypted at once. |
| GET | `/v1/proxies` | List proxies with breaker state, last exit IP, latency, number of bound profiles and `probeClaimedUntil`: until when a session is trying an unhealthy proxy, or `null`. Filters: `status`, `pool_tag`, `limit`, `offset`. |
| PATCH | `/v1/proxies/:id` | Change `label`, `poolTag`, or `status` to `healthy` or `disabled` |
| POST | `/v1/proxies/:id/probe` | Make a request through the proxy now. Updates its breaker and exit IP. |
| POST | `/v1/proxies/:id/reset` | Close the breaker: back to `healthy` |
| DELETE | `/v1/proxies/:id` | Delete a proxy. Its profiles become unbound. On their next run, those that require a proxy take one from their `proxyPoolTag` or fail closed. |
| POST | `/v1/profiles` | Create a profile: `label`, `externalKey`, `proxyId`, `proxyPoolTag`, `requireProxy` (default `true`) and `contextConfig`. Missing parts of the environment are generated, the same way for the same profile. |
| GET | `/v1/profiles` | List profiles with session metadata in `state` (`stateVersion`, `cookiesCount`, `originsCount`, `updatedAt`) but no session content. Filters: `status`, `pool_tag`, `limit` (up to 200), `offset`. |
| GET | `/v1/profiles/:id` | One profile |
| PATCH | `/v1/profiles/:id` | Change `status` to `idle`, `disabled` or `cooldown` (with optional `cooldownSec`, default 900), `label`, `proxyId` (`null` unbinds), or `contextConfig` |
| DELETE | `/v1/profiles/:id` | Delete a profile with its encrypted session and run history |
| POST | `/v1/jobs` | Enqueue `{"profileId", "jobType", "payload", "priority", "delayMs", "attempts", "saveStateOnSuccess"}`. Answers 202 with the job id. |
| GET | `/v1/jobs/:id` | The job's state in BullMQ, its result or last error, and every recorded run of it in `session_runs`. Runs stay available after Redis forgot the job. |

`PATCH /v1/proxies/:id`, `GET /v1/profiles/:id` and the job options after `payload` go beyond
the original specification. While a profile is running, `DELETE` and a `PATCH` to `idle` answer
409. Every other change is accepted and applies from the next run, so `disabled` and `cooldown`
take effect once the current session ends.

Errors look like `{"error": {"code": "PROFILE_NOT_FOUND", "message": "...", "details": [...]}}`.
`details` lists invalid fields by path, without repeating the values that were sent.

| Status | Codes |
| --- | --- |
| 400 | `VALIDATION_FAILED`, `MALFORMED_JSON`, `JOB_INVALID`, `PROXY_INVALID` |
| 401 | `UNAUTHORIZED` |
| 404 | `PROFILE_NOT_FOUND`, `PROXY_NOT_FOUND`, `JOB_NOT_FOUND`, `NOT_FOUND` |
| 409 | `PROFILE_CONFLICT` (duplicate `externalKey`), `PROFILE_LOCKED` (profile is running) |
| 413 | `BODY_TOO_LARGE` |
| 500 | `INTERNAL_ERROR`, with the details in the server log only |
| 503 | `QUEUE_UNAVAILABLE`: Redis is down. Everything that needs only SQLite keeps working. |

## Writing job handlers

A worker is a few lines of wiring around your handlers, one per job type. Start from
[`examples/stateful-worker`](examples/stateful-worker).

```ts
import { SessionExpiredError } from "@pw-session-pool/core";
import { type JobHandlers, parseJob } from "@pw-session-pool/queue";
import { z } from "zod";

const checkOrdersPayload = z.object({ since: z.iso.date() });

export const handlers: JobHandlers = {
  "check-orders": async ({ page, payload, logger }) => {
    const { since } = parseJob(checkOrdersPayload, payload);
    await page.goto("https://shop.example.com/orders");
    if (page.url().includes("/login")) throw new SessionExpiredError();
    const orders = await page.locator(".order").count();
    logger.info("Counted orders", { orders, since });
    return { orders };
  },
};
```

- The page opens with the session that the profile's last successful job left behind. When the
  handler returns, the new session is encrypted and saved. Pass `saveStateOnSuccess: false` with
  a job that must not change it.
- Validate `payload`: whoever can add jobs decides what it contains, including where the browser
  goes. `parseJob()` fails the job at once with `JOB_INVALID` and names the invalid fields
  without their values. Payloads and return values are stored in Redis as plain JSON, so neither
  may contain passwords, tokens or cookies.
- The session includes IndexedDB, where Firebase Authentication and others keep their login.
  Playwright cannot copy `Blob` and `CryptoKey` values, so they come back as empty objects. If a
  site depends on those, or keeps a lot of data there, pass `includeIndexedDB: false` to
  `BrowserPool`. sessionStorage is never saved.
- `signal` aborts on timeout, shutdown or loss of the profile lock. Pass it to anything that is
  not Playwright.
- A handler may also be `{ run, timeoutMs, allowNeedsReauth }`. Login handlers set
  `allowNeedsReauth: true`.

What happens after an error depends on its code:

| Outcome | Codes |
| --- | --- |
| Waits and tries again, without using an attempt | `PROFILE_LOCKED` (3 to 7 seconds), `PROFILE_COOLDOWN` (until the cooldown ends), `PROXY_UNAVAILABLE` while the proxy cools down or another session tries it (at most `PROXY_MAX_DEFERRALS` times per job, then the job fails for good), and `LEASE_LOST`, `POOL_CLOSED` or `SESSION_ABORTED` before the handler started |
| Fails at once | `JOB_INVALID`, `JOB_TYPE_UNKNOWN`, `PROFILE_DISABLED`, `PROFILE_NEEDS_REAUTH`, `PROFILE_NOT_FOUND`, `SESSION_EXPIRED`, `VAULT_DECRYPTION_FAILED` |
| Retried with exponential backoff, 3 attempts by default | Everything else, such as an error thrown by the handler, `JOB_TIMEOUT`, `PROXY_CONNECTION_FAILED`, `QUEUE_UNAVAILABLE`, and `PROXY_UNAVAILABLE` if the proxy is disabled or missing |

`SESSION_EXPIRED` also moves the profile to `needs_reauth`. Until a job type with
`allowNeedsReauth` succeeds on it, other jobs for that profile fail at once.

Two more things to know. Jobs of the same profile run one at a time but not in a guaranteed
order. And every worker of a queue must know every job type in that queue, so give different
kinds of workers different queues (`QUEUE_NAME`).

## Proxies

Proxies come as `http`, `https` or `socks5`. Chromium cannot authenticate to SOCKS5 proxies, so
SOCKS5 with a username is rejected. Use your provider's HTTP endpoint or IP allowlisting instead.

A profile is bound to one proxy for good: the one given as `proxyId`, or else, on its first run,
the healthy proxy with the fewest profiles in its `proxyPoolTag`. Profiles and proxies without a
tag belong to the pool `default`. If only unhealthy proxies are left, a new profile may be bound
to one whose cooldown has ended, as its trial (see below). Otherwise the run fails closed.

Its browser environment (user agent, viewport, scale factor, locale, time zone, color scheme) is
stored when the profile is created, so it stays the same from run to run until a `PATCH`
changes it. What `contextConfig` leaves out is filled in: Chrome 161 on Linux, `en-US`, `UTC`,
light, and one of six common desktop viewports, picked by the profile's `externalKey` or else
its id. Set `locale` and `timezoneId` to match where the proxy exits.

Each proxy has a circuit breaker:

| Status | Meaning |
| --- | --- |
| `healthy` | In use |
| `degraded` | Failed recently, but fewer than `PROXY_FAILURE_THRESHOLD` times in a row. Still in use. |
| `unhealthy` | Out of rotation until its cooldown ends. Exactly one session then gets to try it, across all workers: success closes the breaker, failure reopens it for twice as long, up to 16 times `PROXY_BASE_COOLDOWN_SEC` and never more than an hour. |
| `disabled` | Taken out by an operator. Only `PATCH` or `reset` brings it back. |

A session counts as a success for its proxy only if a response arrived through it. A trial that
ends without a verdict passes to the next session. If its worker crashes, that happens after
`probeClaimTtlMs`, which is `JOB_TIMEOUT_MS` plus one minute unless `ProxyManager` is told
otherwise. While a trial runs, the API shows the end of that claim as the proxy's
`probeClaimedUntil`. Otherwise the field is `null`.

A profile whose proxy is not usable fails with `PROXY_UNAVAILABLE`. A job waits and tries again if
the proxy may recover by itself, at most `PROXY_MAX_DEFERRALS` times (default 8). Then it fails
for good. With `PROXY_ALLOW_POOL_FALLBACK=true` it moves to another healthy proxy of its pool for good instead,
which changes its IP address. A profile with `requireProxy: true`, the default, never connects
directly. Probes go through the proxy only, to `PROXY_PROBE_URL`.

**Deleting a proxy** unbinds its profiles, even with `PROXY_ALLOW_POOL_FALLBACK=false`. On its next
run, a profile that requires a proxy is bound for good to another one from its `proxyPoolTag`, so
its IP address changes, or fails with `PROXY_UNAVAILABLE` if the pool has none. A profile with
`requireProxy: false` connects directly. To keep profiles from moving, leave the fallback off and
set the proxy to `disabled` instead of deleting it: jobs that require it then fail.

## Security

**Encryption at rest.** `CryptoVault` uses AES-256-GCM with a random 96-bit IV and a 128-bit tag
for every write. A payload looks like `keyId:iv:tag:ciphertext`. The additional authenticated
data names the row it belongs to (`profile:<id>`, `proxy:<id>`), so a ciphertext copied onto
another row fails to decrypt instead of handing one profile's session to another. Encrypted:
every `storageState`, proxy usernames and passwords. Not encrypted: labels, `externalKey`,
environments, proxy hosts and ports, the run history (whose error messages are redacted), and
everything in Redis.

**Secrets in output.** `redactSecrets()` runs over every log line, every error stored in SQLite
or Redis, and every error message the API returns. It removes credentials in URLs
(`http://user:pass@host`), `Authorization` and `Cookie` headers up to the end of the line, tokens
and keys in `key=value` and JSON form, and the exact credentials of the proxy at hand. Error
messages are cut to 4,096 characters first. API responses use types that have no field for
credentials in the first place. Configuration errors name the variable, never its value.

**Rotating `VAULT_MASTER_KEY`.** In this order:

1. Generate a new key: `openssl rand -hex 32`.
2. In `.env`, move the old key to `VAULT_PREVIOUS_KEYS=v1:<old key>`, set the new one as
   `VAULT_MASTER_KEY` and give it a new id, `VAULT_KEY_ID=v2`.
3. Restart the API and every worker. From now on they write with `v2` and read both.
4. Run `pnpm rotate-keys`, or `node apps/api/dist/rotate-keys.js` with the same environment. It
   re-encrypts everything that still uses an old key, then checks that every row can be
   decrypted, and fails if one cannot. It is safe while the system runs, and safe to repeat.
5. Remove `VAULT_PREVIOUS_KEYS` and restart again. Keep the old key as long as you keep backups
   that were made before the rotation.

Skipping step 3 makes the processes that only know the old key fail with
`VAULT_DECRYPTION_FAILED` on sessions that were already rotated.

**The API key** grants full control. It must have at least 32 characters, and `pnpm env:init`
generates 64. The API binds to `127.0.0.1` by default.

**Isolation and cleanup.** One active job per profile is enforced twice: by a Redis lock that only
its owner can renew or release (Lua compare-and-set), and by a lease in SQLite. A busy profile
postpones the job with `moveToDelayed`, which costs no attempt. Every context is closed in a
`finally`, with a time limit on the close itself, so neither an exception nor a hung handler
leaves a browser behind.

**Chromium's sandbox** is off by default, as it is in Playwright. Turn it on if your profiles
visit sites you do not trust:

```ts
const engine = new PlaywrightAdapter({ launchOptions: { chromiumSandbox: true } });
const browserPool = new BrowserPool({ store, proxyManager, engine });
```

On Linux it needs a user other than root and unprivileged user namespaces, which Docker's default
seccomp profile and Ubuntu 23.10 and later restrict. Without them Chromium does not start.

## Tuning memory on a 16 GB VPS

Measured on Chromium 161 (headless shell) with a moderately heavy page of 3,000 DOM nodes and a
few megabytes of JavaScript objects: one browser takes about 150 MB, and each open context adds
about 110 MB. Real sites with frameworks, ads and media commonly need 150 to 400 MB per context.
A worker's own Node.js process took 120 to 180 MB.

Per worker process, plan for

```text
200 MB + 2 browsers x 150 MB + MAX_CONCURRENT_CONTEXTS x (memory per context)
```

Count two browsers, because a browser that is being replaced finishes its sessions while its
successor already takes new ones. Profiles that are not running cost nothing but a row and their
encrypted session in SQLite, so thousands of them are no problem. Only open contexts use memory.

Starting points, at 300 MB per context:

| VPS | Worker processes | `MAX_CONCURRENT_CONTEXTS` | Contexts | Workers' memory |
| --- | --- | --- | --- | --- |
| 16 GB, 4 vCPU | 2 | 6 | 12 | about 4.6 GB |
| 16 GB, 8 vCPU | 4 | 6 | 24 | about 9.2 GB |

That leaves room for the operating system, Redis, the API and the page cache. CPU usually runs
out before memory does: count one vCPU for every two or three busy contexts. Several worker
processes beat one large one, because a crash or a blocked event loop then affects fewer sessions.

Then adjust with what you observe:

- `GET /v1/metrics` shows open contexts, `waitingSessions` (jobs waiting for a context slot),
  browsers and the workers' Node.js memory, as the workers reported them in the last 5 seconds.
  Chromium's processes are not included. Measure them with `ps` or `smem`.
- If memory creeps up over the day, lower `MAX_JOBS_PER_BROWSER` (default 50) or
  `MAX_BROWSER_AGE_MS` (default 30 minutes). Replacing a browser is cheap.
- `JOB_TIMEOUT_MS` bounds how long a hung handler occupies a slot.
- `MemoryMax=` in each worker's systemd unit confines a runaway worker to itself. At the limit
  the kernel kills one of the unit's processes, often a Chromium renderer, whose session then
  fails and is retried. If it kills the worker itself, nothing is saved, and its jobs run again
  once their locks expire after a minute.
- A little swap (1 to 2 GB) absorbs spikes. Chromium that actually swaps becomes very slow, so
  treat swap use as a sign to lower the limits.

## Browser engines: patchright and camoufox

The pool talks to browsers through a `BrowserEngineAdapter`. The default `PlaywrightAdapter`
launches Playwright's Chromium, disables Playwright's own signal handlers (the pool closes the
browser itself, after the sessions are saved) and adds switches that keep WebRTC from bypassing
the proxy.

**patchright** has exactly Playwright's API, so it can take the place of the `playwright`
package. Install it under that name in your project's `package.json`:

```json
{
  "dependencies": { "playwright": "npm:patchright@1.66.1" }
}
```

```ts
// The default adapter now launches patchright's Chromium. The name shows up in logs and metrics.
const browserPool = new BrowserPool({ store, proxyManager, engine: new PlaywrightAdapter({ name: "patchright" }) });
```

Install its browser with `npx patchright install chromium`, or pass
`launchOptions: { channel: "chrome" }` to use an installed Chrome, as patchright recommends.
patchright also recommends keeping Chrome's own user agent: create its profiles with
`"contextConfig": {"userAgent": null}`. This was checked with npm and patchright 1.66.1, at type
level and at runtime: the pool's default adapter launched patchright, whose pages report
`navigator.webdriver` as `false`. Installing patchright next to Playwright and passing its
`chromium` to the adapter does not compile, because the two packages declare their types
separately and they differ in places.

**camoufox** is a Firefox build, so it needs an adapter of its own. The Chromium switches mean
nothing to Firefox, so the adapter turns WebRTC off itself:

```ts
import type { BrowserEngineAdapter, BrowserInstance, LaunchOptions } from "@pw-session-pool/core";
import { Camoufox } from "camoufox-js";

export class CamoufoxAdapter implements BrowserEngineAdapter {
  readonly name = "camoufox";

  launch({ headless }: LaunchOptions): Promise<BrowserInstance> {
    return Camoufox({
      headless,
      // WebRTC would bypass the proxy and reveal the server's own address.
      block_webrtc: true,
      // The pool closes the browser itself, after its sessions are saved.
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
    });
  }
}
```

Fetch the browser with `npx camoufox-js fetch`. camoufox generates a consistent fingerprint of
its own, so create its profiles with `"contextConfig": {"userAgent": null}`: a Chrome user agent
would contradict it. This adapter compiles against camoufox-js 0.14.0, which brings its own
playwright-core 1.62, next to Playwright 1.66. It is not part of the test suite, and handlers on
it should keep to Playwright features that 1.62 already had.

Any other engine works the same way: implement `launch()`, make sure WebRTC cannot leave
outside the proxy, and keep the engine from closing the browser on `SIGINT` or `SIGTERM`.

## Signing in with @cf-auto-otp/sdk

For sites that sign in with a code sent by e-mail, a login job can wait for the code with
[`@cf-auto-otp/sdk`](https://www.npmjs.com/package/@cf-auto-otp/sdk). After the handler returns,
the pool encrypts the new session and saves it with the profile, so later jobs start signed in:

```ts
login: {
  allowNeedsReauth: true,
  run: async ({ page, profile, signal }) => {
    const email = profile.externalKey ?? "";
    // Bound to the session, so the wait ends as soon as the session is aborted.
    const otp = new AutoOtpClient({ baseUrl, apiKey, fetch: (input, init) => fetch(input, { ...init, signal }) });
    await page.goto("https://app.example.com/login");
    await page.getByLabel("E-mail").fill(email);
    const requestedAt = Math.floor(Date.now() / 1_000);
    await page.getByRole("button", { name: "Send code" }).click();
    const message = await otp.waitForOtp({ to: email, since: requestedAt, timeoutMs: 60_000 });
    if (message?.otp_code == null) throw new Error("No code arrived");
    await page.getByLabel("Code").fill(message.otp_code);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.waitForURL((url) => url.pathname === "/account");
  },
},
```

Other jobs throw `SessionExpiredError` when they find the session gone. The profile then waits in
`needs_reauth` until a login job succeeds. [`examples/with-auto-otp`](examples/with-auto-otp) has
the complete worker and a demo that runs offline, with a stand-in for the cf-auto-otp API.

## Operations

**Stopping.** On `SIGTERM` or `SIGINT` a worker stops taking jobs, gives running sessions up to
`SHUTDOWN_TIMEOUT_MS` (25 seconds) to finish and save, aborts the rest (their jobs are retried if
attempts are left), closes every browser, releases its locks and exits. A second signal more
than a second later exits at once. Allow 70 seconds before a supervisor kills it, and send the
signal to the worker process only: see the systemd unit above. A worker that is killed anyway
leaves its profiles locked until their locks and leases expire after 60 seconds. Its jobs then
run again, and every run on record states how it ended.

**Redis.** BullMQ needs `maxmemory-policy noeviction`: an evicted key is a lost job or a lost
profile lock. The included Compose file sets it and turns on AOF persistence. Profiles, sessions
and proxies live in SQLite, so losing Redis loses queued jobs but no sessions.

**Backups.** Back up the SQLite file with `sqlite3 pool.sqlite ".backup backup.sqlite"`, which is
safe while it is in use, and keep `VAULT_MASTER_KEY` somewhere else. A backup without the key
reveals no sessions. With the key, it reveals all of them.

**Run history** grows by one row per attempt, and by one each time a job waits for its proxy.
`RUN_RETENTION_DAYS` makes the API delete older runs every six hours.

**Scale.** The API and every worker open the same SQLite file, so they run on one machine. That
machine can run as many worker processes as its memory allows. Spreading workers across
machines would need another implementation of the `ProfileStore` interface, backed by a
database server.

**Redis down.** The API keeps serving everything that only needs SQLite and answers 503 for the
queue. Workers wait and reconnect by themselves.

## Configuration

All settings are environment variables. [`.env.example`](.env.example) lists and explains each
one, and `pnpm env:init` turns it into a `.env` with new keys.

| Variable | Default | Used by |
| --- | --- | --- |
| `DATABASE_PATH` | required, absolute | API, workers |
| `VAULT_MASTER_KEY` | required, 32 bytes as hex or base64 | API, workers |
| `VAULT_KEY_ID`, `VAULT_PREVIOUS_KEYS` | `v1`, none | API, workers |
| `PROXY_FAILURE_THRESHOLD`, `PROXY_BASE_COOLDOWN_SEC` | `3`, `60` | API, workers |
| `PROXY_ALLOW_POOL_FALLBACK` | `false` | API, workers |
| `PROXY_MAX_DEFERRALS` | `8` | workers |
| `PROXY_PROBE_URL`, `PROXY_PROBE_TIMEOUT_MS` | `https://api.ipify.org?format=json`, `8000` | API |
| `HEADLESS` | `true` | workers |
| `MAX_CONCURRENT_CONTEXTS` | `6` | workers |
| `MAX_JOBS_PER_BROWSER`, `MAX_BROWSER_AGE_MS` | `50`, `1800000` | workers |
| `JOB_TIMEOUT_MS` | `120000` | workers |
| `REDIS_URL` | required | API, workers |
| `REDIS_KEY_PREFIX`, `QUEUE_NAME` | `pwsp`, `sessions` | API, workers |
| `SHUTDOWN_TIMEOUT_MS` | `25000` | API, workers |
| `API_HOST`, `API_PORT` | `127.0.0.1`, `8787` | API |
| `API_KEY` | required, at least 32 characters | API |
| `RUN_RETENTION_DAYS` | `0`, which keeps runs forever | API |
| `LOG_LEVEL` | `info` | API, workers |

## Development

```sh
pnpm typecheck                  # every package, from source
pnpm test                       # needs no services, only Playwright's Chromium
REDIS_URL=redis://127.0.0.1:6379 pnpm test
pnpm build
```

Without `REDIS_URL`, the queue tests run on an in-memory Redis. With it, they also run on real
Redis and BullMQ, including whole worker processes with real Chromium that are stopped with
`SIGTERM`, `SIGINT` and `SIGKILL`. The core suite drives real headless Chromium through local
proxies. `SKIP_BROWSER_TESTS=1` skips those tests on machines without Chromium. CI runs
typecheck, tests and build on Node.js 22 and 24, and the tests on real Redis and both demos
on Node.js 22.

The code follows a few rules: no `TODO`, `as any` or `@ts-ignore`, no empty `catch`, only
prepared SQL statements, and a `finally` around every browser context.

## License

[MIT](LICENSE)

Created in [T3 Code](https://t3.codes).
