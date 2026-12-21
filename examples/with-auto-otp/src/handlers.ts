import { AutoOtpClient } from "@cf-auto-otp/sdk";
import { SessionExpiredError, SessionPoolError } from "@pw-session-pool/core";
import type { JobContext, JobHandlers } from "@pw-session-pool/queue";
import { z } from "zod";

const CODE_TIMEOUT_MS = 60_000;

export interface HandlerOptions {
  /** The site to sign in to. */
  siteUrl: string;
  /** Where cf-auto-otp runs, and its API key. */
  autoOtp: { baseUrl: string; apiKey: string };
}

/**
 * Each profile is one account of the site. Its `externalKey` is the account's e-mail address,
 * an alias that cf-auto-otp receives mail for.
 */
export function createHandlers({ siteUrl, autoOtp }: HandlerOptions): JobHandlers {
  return {
    // The only job type that runs on a profile in `needs_reauth`. Succeeding makes it usable again.
    login: { allowNeedsReauth: true, timeoutMs: CODE_TIMEOUT_MS + 30_000, run: (job) => signIn(job) },

    "read-balance": async ({ page }) => {
      await page.goto(new URL("/account", siteUrl).href);
      // The site sends visitors without a valid session to its login page. Throwing this
      // marks the profile `needs_reauth`, and its jobs wait for a login job instead of retrying.
      if (new URL(page.url()).pathname === "/login") throw new SessionExpiredError();
      return { balance: await page.getByTestId("balance").innerText() };
    },
  };

  async function signIn({ page, profile, signal, logger }: JobContext): Promise<{ signedInAs: string }> {
    const email = z.email().safeParse(profile.externalKey);
    if (!email.success) {
      // A code with a permanent meaning: retrying cannot help, so the job fails right away.
      throw new SessionPoolError("JOB_INVALID", `Profile ${profile.id} needs its e-mail address as externalKey`);
    }
    // Bound to the session, so the wait ends as soon as the session is aborted.
    const otp = new AutoOtpClient({ ...autoOtp, fetch: (input, init) => fetch(input, { ...init, signal }) });

    await page.goto(new URL("/login", siteUrl).href);
    await page.getByLabel("E-mail").fill(email.data);
    // Whole seconds, like the timestamps of the messages. Taken before the code is requested.
    const requestedAt = Math.floor(Date.now() / 1_000);
    await page.getByRole("button", { name: "Send code" }).click();

    const message = await otp.waitForOtp({ to: email.data, since: requestedAt, timeoutMs: CODE_TIMEOUT_MS });
    if (message?.otp_code == null) throw new Error(`No code arrived within ${CODE_TIMEOUT_MS / 1_000} seconds`);
    logger.info("Received a sign-in code", { messageId: message.id });

    await page.getByLabel("Code").fill(message.otp_code);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.waitForURL((url) => url.pathname === "/account");
    // Returning is all it takes: the pool encrypts the new cookies and saves them with the profile.
    return { signedInAs: email.data };
  }
}
