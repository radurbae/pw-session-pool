import type { APIResponse, BrowserContext, Page, Request, Response } from "playwright";
import { errorChain } from "../errors.js";

/** Chromium (`ERR_*`) and Firefox (`NS_ERROR_*`) errors that only the proxy can cause. */
const PROXY_FAULT =
  /\bERR_PROXY_[A-Z_]+|\bERR_TUNNEL_CONNECTION_FAILED|\bERR_SOCKS_CONNECTION_[A-Z_]+|\bERR_HTTPS_PROXY_TUNNEL_RESPONSE\w*|\bERR_NO_SUPPORTED_PROXIES|\bERR_MANDATORY_PROXY_CONFIGURATION_FAILED|\bERR_UNEXPECTED_PROXY_AUTH|\bNS_ERROR_PROXY_[A-Z_]+|\bNS_ERROR_UNKNOWN_PROXY_HOST|\b407 Proxy Authentication Required/;

/** `context.request` connects from Node. With a proxy set, its only peer is the proxy. */
const API_REQUEST_FAULT = /apiRequestContext\.\w+: (connect E[A-Z]+|getaddrinfo E[A-Z_]+) (\S+)/;

/** Returns the proxy-related part of an error or its causes, or null if the proxy is not to blame. */
export function findProxyFault(error: unknown, proxy: { host: string; port: number }): string | null {
  for (const { message } of errorChain(error)) {
    const browserFault = PROXY_FAULT.exec(message);
    if (browserFault !== null) return browserFault[0];
    const [, reason, peer] = API_REQUEST_FAULT.exec(message) ?? [];
    if (reason !== undefined && (peer === proxy.host || peer?.endsWith(`:${proxy.port}`))) return reason;
  }
  return null;
}

/**
 * Remembers whether the page's latest navigation failed at the proxy, because the error a
 * handler sees often does not say so. With rejected credentials Chromium lets `page.goto`
 * run into a plain timeout on https, and shows the proxy's 407 page as a success on http.
 *
 * Only main-frame navigations count. Proxies commonly block individual trackers, and that
 * must not take the proxy out of rotation.
 */
export class NavigationFaultMonitor {
  #fault: string | null = null;

  constructor(page: Page) {
    page.on("response", (response) => {
      const request = response.request();
      if (!isMainNavigation(request, page)) return;
      // Over https a proxy's 407 always ends in `requestfailed`. A 407 that arrives as a
      // normal https response was sent by the site, which must not be able to blame the proxy.
      const isProxyReply = response.status() === 407 && request.url().startsWith("http:");
      this.#fault = isProxyReply ? "407 Proxy Authentication Required" : null;
    });
    page.on("requestfailed", (request) => {
      if (!isMainNavigation(request, page)) return;
      this.#fault = PROXY_FAULT.exec(request.failure()?.errorText ?? "")?.[0] ?? null;
    });
  }

  get fault(): string | null {
    return this.#fault;
  }
}

/**
 * Notices whether anything was answered through the context's proxy, which is what proves that
 * the proxy works. Covers every page of the context as well as `context.request`.
 *
 * Playwright loads placeholder pages of its own when it reads the storage state, so ask before.
 */
export class ProxyTrafficMonitor {
  #sawResponse = false;

  constructor(context: BrowserContext) {
    context.on("response", (response) => {
      if (!response.fromServiceWorker() && cameThroughProxy(response)) this.#sawResponse = true;
    });
    // API requests emit no events. Playwright routes `get`, `post` and the rest through `fetch`.
    const api = context.request;
    const send = api.fetch.bind(api);
    api.fetch = async (...args) => {
      const response = await send(...args);
      if (cameThroughProxy(response)) this.#sawResponse = true;
      return response;
    };
  }

  get sawResponse(): boolean {
    return this.#sawResponse;
  }
}

/** False for `data:` and `blob:` URLs, which never leave the browser, and for the proxy's own 407. */
function cameThroughProxy(response: Response | APIResponse): boolean {
  const url = response.url();
  return url.startsWith("https:") || (url.startsWith("http:") && response.status() !== 407);
}

function isMainNavigation(request: Request, page: Page): boolean {
  if (!request.isNavigationRequest()) return false;
  try {
    return request.frame() === page.mainFrame();
  } catch {
    // Playwright throws when the frame does not exist yet. That is never the main frame.
    return false;
  }
}
