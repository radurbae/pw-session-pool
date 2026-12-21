import { withDeadline } from "../async.js";
import { PoolClosedError, SessionPoolError } from "../errors.js";
import type { Logger } from "../logger.js";
import type { BrowserInstance } from "./adapter.js";

/** Browsers that die right after launch before we stop trying and report the problem. */
const MAX_DEAD_LAUNCHES = 3;

export interface BrowserRecyclerOptions {
  launch: () => Promise<BrowserInstance>;
  maxJobsPerBrowser: number;
  maxBrowserAgeMs: number;
  closeTimeoutMs: number;
  logger: Logger;
}

/** A browser on loan to one session. Always call `release`. */
export interface BrowserLoan {
  readonly instance: BrowserInstance;
  /** Aborts if the browser process dies while the session is using it. */
  readonly crashed: AbortSignal;
  /** Takes the browser out of rotation, for example because it stopped responding. */
  retire(reason: string): void;
  release(): void;
}

interface ManagedBrowser {
  readonly id: number;
  readonly instance: BrowserInstance;
  readonly crash: AbortController;
  readonly ageTimer: NodeJS.Timeout;
  sessions: number;
  active: number;
  state: "open" | "draining" | "closing" | "gone";
}

/**
 * Keeps one browser in rotation and replaces it after enough sessions or enough time, since
 * long-lived Chromium processes grow without bound. A browser being replaced finishes its
 * running sessions first, so two can overlap for a while.
 */
export class BrowserRecycler {
  readonly #options: BrowserRecyclerOptions;
  readonly #browsers = new Set<ManagedBrowser>();
  readonly #closing = new Set<Promise<void>>();
  #current: ManagedBrowser | null = null;
  #launching: Promise<ManagedBrowser> | null = null;
  #launched = 0;
  #closed = false;

  constructor(options: BrowserRecyclerOptions) {
    this.#options = options;
  }

  get stats(): { activeBrowsers: number; drainingBrowsers: number; browsersLaunched: number } {
    let draining = 0;
    for (const browser of this.#browsers) if (browser.state !== "open") draining += 1;
    return {
      activeBrowsers: this.#browsers.size,
      drainingBrowsers: draining,
      browsersLaunched: this.#launched,
    };
  }

  async checkout(): Promise<BrowserLoan> {
    let deadLaunches = 0;
    for (;;) {
      if (this.#closed) throw new PoolClosedError();
      const browser = this.#current ?? (await this.#launchOnce());
      if (!browser.instance.isConnected()) {
        this.#forget(browser);
        deadLaunches += 1;
        if (deadLaunches >= MAX_DEAD_LAUNCHES) {
          throw new SessionPoolError("BROWSER_CRASHED", "The browser keeps exiting right after launch");
        }
        continue;
      }
      // While this call waited for the launch, others may have used the browser up.
      if (browser.state === "open") return this.#lend(browser);
    }
  }

  /** Closes every browser, including ones still in use. Finish sessions first. */
  async close(): Promise<void> {
    this.#closed = true;
    await this.#launching?.catch((error: unknown) => {
      this.#options.logger.debug("Launch that was pending during shutdown did not complete", { error });
    });
    for (const browser of this.#browsers) this.#shutDown(browser);
    await Promise.all(this.#closing);
  }

  #launchOnce(): Promise<ManagedBrowser> {
    this.#launching ??= this.#launch().finally(() => {
      this.#launching = null;
    });
    return this.#launching;
  }

  async #launch(): Promise<ManagedBrowser> {
    const instance = await this.#options.launch();
    this.#launched += 1;
    const browser: ManagedBrowser = {
      id: this.#launched,
      instance,
      crash: new AbortController(),
      ageTimer: setTimeout(() => this.#retire(browser, "age limit"), this.#options.maxBrowserAgeMs),
      sessions: 0,
      active: 0,
      state: "open",
    };
    browser.ageTimer.unref();
    this.#browsers.add(browser);
    instance.on("disconnected", () => this.#onDisconnected(browser));
    if (this.#closed) {
      this.#shutDown(browser);
      throw new PoolClosedError();
    }
    this.#current = browser;
    this.#options.logger.info("Browser launched", { browserId: browser.id });
    return browser;
  }

  #lend(browser: ManagedBrowser): BrowserLoan {
    browser.active += 1;
    browser.sessions += 1;
    if (browser.sessions >= this.#options.maxJobsPerBrowser) this.#retire(browser, "session limit");

    let released = false;
    return {
      instance: browser.instance,
      crashed: browser.crash.signal,
      retire: (reason) => this.#retire(browser, reason),
      release: () => {
        if (released) return;
        released = true;
        browser.active -= 1;
        this.#closeIfDrained(browser);
      },
    };
  }

  #retire(browser: ManagedBrowser, reason: string): void {
    if (browser.state !== "open") return;
    browser.state = "draining";
    clearTimeout(browser.ageTimer);
    if (this.#current === browser) this.#current = null;
    this.#options.logger.info("Recycling browser", { browserId: browser.id, reason, sessions: browser.sessions });
    this.#closeIfDrained(browser);
  }

  #closeIfDrained(browser: ManagedBrowser): void {
    if (browser.state === "draining" && browser.active === 0) this.#shutDown(browser);
  }

  #shutDown(browser: ManagedBrowser): void {
    if (browser.state === "closing" || browser.state === "gone") return;
    browser.state = "closing";
    clearTimeout(browser.ageTimer);
    if (this.#current === browser) this.#current = null;

    const closing = withDeadline(browser.instance.close(), {
      timeoutMs: this.#options.closeTimeoutMs,
      onTimeout: () => new Error(`Browser did not close within ${this.#options.closeTimeoutMs} ms`),
    })
      .catch((error: unknown) => {
        this.#options.logger.error("Browser did not close cleanly", { browserId: browser.id, error });
      })
      .finally(() => {
        this.#forget(browser);
        this.#closing.delete(closing);
      });
    this.#closing.add(closing);
  }

  #onDisconnected(browser: ManagedBrowser): void {
    const expected = browser.state === "closing" || browser.state === "gone";
    this.#forget(browser);
    if (expected) return;
    this.#options.logger.error("Browser exited unexpectedly", {
      browserId: browser.id,
      interruptedSessions: browser.active,
    });
    browser.crash.abort(new SessionPoolError("BROWSER_CRASHED", "The browser process exited during the session"));
  }

  #forget(browser: ManagedBrowser): void {
    browser.state = "gone";
    clearTimeout(browser.ageTimer);
    if (this.#current === browser) this.#current = null;
    this.#browsers.delete(browser);
  }
}
