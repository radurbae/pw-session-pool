import type {
  Browser,
  BrowserContext,
  BrowserContextOptions,
  LaunchOptions as PlaywrightLaunchOptions,
} from "playwright";

/**
 * Chromium sends WebRTC traffic over UDP, which ignores HTTP and SOCKS proxies. Any page
 * could then learn the server's real IP address from a STUN reply. These switches make
 * WebRTC use the proxy or nothing. Both are needed: the headless shell only honours the
 * first one, regular Chromium and Chrome only the second.
 */
export const FAIL_CLOSED_CHROMIUM_ARGS: readonly string[] = [
  "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
  "--webrtc-ip-handling-policy=disable_non_proxied_udp",
];

export interface LaunchOptions {
  headless: boolean;
  args: readonly string[];
}

/** The part of a Playwright `Browser` the pool relies on. */
export interface BrowserInstance {
  newContext(options: BrowserContextOptions): Promise<BrowserContext>;
  isConnected(): boolean;
  close(): Promise<void>;
  on(event: "disconnected", listener: () => void): unknown;
}

/**
 * Starts browsers for the pool. Implement this to use another engine.
 *
 * An adapter carries two responsibilities of its own. WebRTC must not bypass the proxy,
 * and the engine must not close the browser by itself on SIGINT or SIGTERM, because the
 * pool still has sessions to finish and save at that point.
 */
export interface BrowserEngineAdapter {
  readonly name: string;
  launch(options: LaunchOptions): Promise<BrowserInstance>;
}

/**
 * Anything with Playwright's `chromium.launch`, typed with Playwright's declarations. patchright
 * declares its own, so it is installed under Playwright's name instead (see the README).
 */
export interface ChromiumLauncher {
  launch(options?: PlaywrightLaunchOptions): Promise<BrowserInstance>;
}

export interface PlaywrightAdapterOptions {
  /** Shown in logs and metrics. Defaults to `playwright`. */
  name?: string;
  /** Defaults to `chromium` from the `playwright` package, imported on first launch. */
  browserType?: ChromiumLauncher;
  /** Further launch options, for example `channel`, `executablePath` or `chromiumSandbox`. */
  launchOptions?: Omit<
    PlaywrightLaunchOptions,
    "headless" | "args" | "proxy" | "handleSIGINT" | "handleSIGTERM" | "handleSIGHUP"
  >;
}

/** Default engine. Also drives any Chromium build with a Playwright-compatible API. */
export class PlaywrightAdapter implements BrowserEngineAdapter {
  readonly name: string;
  readonly #browserType: ChromiumLauncher | undefined;
  readonly #launchOptions: PlaywrightAdapterOptions["launchOptions"];

  constructor(options: PlaywrightAdapterOptions = {}) {
    this.name = options.name ?? "playwright";
    this.#browserType = options.browserType;
    this.#launchOptions = options.launchOptions;
  }

  async launch(options: LaunchOptions): Promise<BrowserInstance> {
    const browserType = this.#browserType ?? (await loadChromium());
    return browserType.launch({
      ...this.#launchOptions,
      headless: options.headless,
      // Chromium honours the last occurrence of a switch, so caller args cannot undo ours.
      args: [...options.args, ...FAIL_CLOSED_CHROMIUM_ARGS],
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
    });
  }
}

async function loadChromium(): Promise<{ launch(options?: PlaywrightLaunchOptions): Promise<Browser> }> {
  return (await import("playwright")).chromium;
}
