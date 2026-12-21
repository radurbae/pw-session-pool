# Example: signing in with codes from `@cf-auto-otp/sdk`

For accounts on sites that sign in with a one-time code sent by e-mail. A
[cf-auto-otp](https://github.com/radurbae/cf-auto-otp) deployment receives the mail for the
account's alias. The `login` handler requests a code, waits for it with `waitForOtp()` and enters
it. Once the handler returns, the pool encrypts the new cookies and saves them with the profile,
so later jobs start signed in and no further code is needed until the site ends the session.

| Path | Shows |
| --- | --- |
| [`src/handlers.ts`](src/handlers.ts) | `login`, which may run on a profile in `needs_reauth`, and `read-balance`, which detects a lost session |
| [`src/worker.ts`](src/worker.ts) | The worker process |
| [`demo/`](demo) | A shop with sign-in by code, a stand-in for the cf-auto-otp API, and the script |

## How the pieces fit

1. Create one profile per account, with the account's e-mail alias as `externalKey`.
2. Add jobs as usual. When a handler finds the session gone, it throws `SessionExpiredError`. The
   job fails without retries, and the profile moves to `needs_reauth`, where only job types with
   `allowNeedsReauth: true` may run.
3. The producer adds a `login` job. Its success returns the profile to `idle` with a new session.
   Then it adds the original job again.

The SDK client inside the handler gets a `fetch` bound to the session's `signal`, so waiting for a
code stops as soon as the session is aborted.

## Run the demo

The stand-in for cf-auto-otp keeps mail in memory, so the demo runs offline. It needs Redis and
Chromium:

```sh
pnpm demo:otp
```

```text
Created a profile for shop-3f9a1c@inbox.test
No valid session, so a login job runs first
Signed in as shop-3f9a1c@inbox.test
Balance: 42.00
Balance: 42.00
The shop ends every session
No valid session, so a login job runs first
Signed in as shop-3f9a1c@inbox.test
Balance: 42.00
Two logins for three visits: the saved session was used whenever it was still valid
```

## With a real cf-auto-otp deployment

Adapt the selectors in `src/handlers.ts` to your site's login form, then start the worker with
the usual `.env` and three more variables:

```sh
SITE_URL=https://app.example.com \
AUTO_OTP_BASE_URL=https://cf-auto-otp.<your-subdomain>.workers.dev \
AUTO_OTP_API_KEY=<key> \
pnpm --filter @pw-session-pool/example-with-auto-otp dev
```

`generateAlias()` creates an address for a new account. Use this only with sites and accounts you
are allowed to automate.
