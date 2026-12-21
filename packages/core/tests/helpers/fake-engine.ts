import { EventEmitter } from "node:events";
import type { BrowserContext, BrowserContextOptions, Page } from "playwright";
import type { BrowserEngineAdapter, BrowserInstance, LaunchOptions, StorageState } from "../../src/index.js";

export class FakePage extends EventEmitter {
  closed = false;
  readonly #frame = {};

  constructor(readonly context: FakeContext) {
    super();
  }

  mainFrame(): object {
    return this.#frame;
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  /** Replays the events Chromium emits for a navigation, or for a subresource. */
  emitRequest(event: { url: string; status?: number; errorText?: string; isNavigation?: boolean; fromServiceWorker?: boolean }): void {
    const request = {
      url: () => event.url,
      isNavigationRequest: () => event.isNavigation ?? true,
      frame: () => this.#frame,
      failure: () => (event.errorText === undefined ? null : { errorText: event.errorText }),
    };
    if (event.status !== undefined) {
      const response = {
        url: () => event.url,
        status: () => event.status,
        request: () => request,
        fromServiceWorker: () => event.fromServiceWorker ?? false,
      };
      this.emit("response", response);
      this.context.emit("response", response);
    }
    if (event.errorText !== undefined) this.emit("requestfailed", request);
  }
}

export class FakeContext extends EventEmitter {
  readonly openPages: FakePage[] = [];
  /** Answers every API request with this status, as `context.request` would. */
  readonly request = {
    fetch: async (url: string) => ({ url: () => url, status: () => 200 }),
    get(url: string) {
      return this.fetch(url);
    },
  };
  /** What the pool asked for each time it read the state. */
  readonly stateRequests: unknown[] = [];
  state: StorageState;
  closed = false;

  constructor(
    readonly engine: FakeEngine,
    readonly options: BrowserContextOptions,
  ) {
    super();
    this.state = typeof options.storageState === "object" ? options.storageState : { cookies: [], origins: [] };
    engine.openContexts += 1;
    engine.peakOpenContexts = Math.max(engine.peakOpenContexts, engine.openContexts);
  }

  pages(): FakePage[] {
    return this.openPages;
  }

  async newPage(): Promise<FakePage> {
    const page = new FakePage(this);
    this.openPages.push(page);
    return page;
  }

  async storageState(options?: unknown): Promise<StorageState> {
    this.stateRequests.push(options);
    await this.engine.hooks.beforeStorageState?.();
    return this.state;
  }

  async close(): Promise<void> {
    await this.engine.hooks.beforeContextClose?.();
    if (this.closed) return;
    this.closed = true;
    this.engine.openContexts -= 1;
  }
}

export class FakeBrowser extends EventEmitter implements BrowserInstance {
  readonly contexts: FakeContext[] = [];
  connected = true;

  constructor(readonly engine: FakeEngine) {
    super();
  }

  async newContext(options: BrowserContextOptions): Promise<BrowserContext> {
    await this.engine.hooks.beforeNewContext?.();
    const context = new FakeContext(this.engine, options);
    this.contexts.push(context);
    return asPlaywright<BrowserContext>(context);
  }

  isConnected(): boolean {
    return this.connected;
  }

  async close(): Promise<void> {
    this.disconnect();
  }

  /** Same event for a clean close and for a crash, as in Playwright. */
  disconnect(): void {
    if (!this.connected) return;
    this.connected = false;
    this.emit("disconnected");
  }
}

export interface FakeEngineHooks {
  beforeLaunch?: () => Promise<void> | void;
  beforeNewContext?: () => Promise<void> | void;
  beforeStorageState?: () => Promise<void> | void;
  beforeContextClose?: () => Promise<void> | void;
}

export class FakeEngine implements BrowserEngineAdapter {
  readonly name = "fake";
  readonly browsers: FakeBrowser[] = [];
  readonly launches: LaunchOptions[] = [];
  hooks: FakeEngineHooks = {};
  openContexts = 0;
  peakOpenContexts = 0;

  get contexts(): FakeContext[] {
    return this.browsers.flatMap((browser) => browser.contexts);
  }

  async launch(options: LaunchOptions): Promise<BrowserInstance> {
    this.launches.push(options);
    await this.hooks.beforeLaunch?.();
    const browser = new FakeBrowser(this);
    this.browsers.push(browser);
    return browser;
  }
}

/** Recovers the fake behind the Playwright object a handler receives. */
export function fakeOf(page: Page): FakePage;
export function fakeOf(context: BrowserContext): FakeContext;
export function fakeOf(value: Page | BrowserContext): FakePage | FakeContext {
  const candidate: unknown = value;
  if (candidate instanceof FakePage || candidate instanceof FakeContext) return candidate;
  throw new Error("not a fake Playwright object");
}

/** The fakes implement only what the pool calls, so this is the one place that widens them. */
function asPlaywright<T>(fake: FakeContext): T {
  return fake as unknown as T;
}
