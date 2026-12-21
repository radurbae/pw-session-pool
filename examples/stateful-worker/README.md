# Example: a stateful worker

A worker process with one custom job type, `visit`. Each job runs in a new browser context that
starts with the cookies and localStorage the profile had at the end of its last successful job.
Whatever the handler leaves behind is encrypted and saved for the next one.

| Path | Shows |
| --- | --- |
| [`src/handlers.ts`](src/handlers.ts) | A job handler: validate the payload, use the page, return a result |
| [`src/worker.ts`](src/worker.ts) | A worker process ready to deploy: configuration, wiring, graceful shutdown |
| [`demo/`](demo) | A local site that counts visits in a cookie, and a script that drives a worker process |

## Run the demo

It needs Redis and Chromium, but no `.env`: it creates a temporary database and key, and removes
them again.

```sh
pnpm install
pnpm browsers:install
pnpm redis:up      # or set REDIS_URL to any Redis 7
pnpm demo
```

```text
alice  visit 1
alice  visit 2
bob    visit 1
Stopping the worker with SIGTERM and starting a new one
alice  visit 3
Alice's session survived, and Bob never saw it
```

## Run it with the API

```sh
pnpm env:init      # creates .env with new keys
pnpm api:dev       # terminal 1: the control plane on http://127.0.0.1:8787
pnpm worker:dev    # terminal 2: this worker
```

```sh
API_KEY=$(grep '^API_KEY=' .env | cut -d= -f2)
api() { curl -s -H "x-api-key: $API_KEY" -H "content-type: application/json" "$@"; }

# Without a proxy for this try. By default a profile requires one and fails closed without it.
api -X POST http://127.0.0.1:8787/v1/profiles -d '{"label": "first", "requireProxy": false}'
api -X POST http://127.0.0.1:8787/v1/jobs \
  -d '{"profileId": "<profile id>", "jobType": "visit", "payload": {"url": "https://example.com"}}'
api http://127.0.0.1:8787/v1/jobs/<job id>
```

To run the built worker, as a deployment would: `pnpm build`, then
`node --env-file=.env examples/stateful-worker/dist/worker.js`.

## Writing handlers

- A handler receives `page`, `context`, `profile`, `payload`, `job`, `signal` and `logger`.
  Pass `signal` to anything that is not Playwright: it aborts on timeout, shutdown or loss of
  the profile lock.
- Validate `payload`. Whoever can add jobs decides what it contains, including where the browser
  goes.
- The return value is stored in Redis as plain JSON and shown by the API. Never return cookies,
  tokens or passwords.
- Throw `SessionExpiredError` when the site shows that the saved session is no longer valid. The
  profile then waits in `needs_reauth` for a login job, see [`with-auto-otp`](../with-auto-otp).
- Any other error fails the attempt, and BullMQ retries it. A failed attempt never overwrites
  the saved session.
