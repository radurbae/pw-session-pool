import { isIP, type Socket } from "node:net";
import { buildConnector, type Dispatcher, Pool, ProxyAgent, request, Socks5ProxyAgent } from "undici";
import { withDeadline } from "../async.js";
import type { ResolvedProxy } from "../types.js";

const MAX_BODY_BYTES = 64 * 1024;

export interface ProbeRequest {
  proxy: ResolvedProxy;
  url: string;
  /** Budget for the whole probe: connecting, the proxy handshake and the response. */
  timeoutMs: number;
}

export interface ProbeResponse {
  latencyMs: number;
  /** Address the target saw, if the endpoint echoes it as text or JSON. */
  exitIp: string | null;
}

export type ProxyProbe = (request: ProbeRequest) => Promise<ProbeResponse>;

/** Requests `url` through the proxy. There is no direct-connection path in this module. */
export const probeThroughProxy: ProxyProbe = async ({ proxy, url, timeoutMs }) => {
  const { dispatcher, destroy } = createDispatcher(proxy, new URL(url), timeoutMs);
  try {
    // An abort signal would not do: undici ignores it until the proxy has opened the tunnel.
    return await withDeadline(sendProbe(url, dispatcher), {
      timeoutMs,
      onTimeout: () => new Error("Timed out waiting for a response through the proxy"),
    });
  } finally {
    await destroy();
  }
};

async function sendProbe(url: string, dispatcher: Dispatcher): Promise<ProbeResponse> {
  const startedAt = performance.now();
  const response = await request(url, {
    dispatcher,
    headers: { accept: "application/json, text/plain;q=0.9, */*;q=0.1" },
  });
  const body = await readLimited(response.body);
  const latencyMs = Math.round(performance.now() - startedAt);
  if (response.statusCode < 200 || response.statusCode > 299) {
    throw new Error(`Probe endpoint answered with HTTP ${response.statusCode}`);
  }
  return { latencyMs, exitIp: findIpAddress(body) };
}

function createDispatcher(
  proxy: ResolvedProxy,
  target: URL,
  timeoutMs: number,
): { dispatcher: Dispatcher; destroy(): Promise<void> } {
  const sockets: Socket[] = [];
  const connectWithTimeout = buildConnector({ timeout: timeoutMs });
  const connect: buildConnector.connector = ({ servername = "", ...options }, callback) => {
    // undici would name an IP address as TLS server name, which Node 25 and later reject.
    connectWithTimeout({ ...options, servername: isIP(servername) === 0 ? servername : undefined }, (...result) => {
      if (result[1] !== null) sockets.push(result[1]);
      callback(...result);
    });
  };
  const dispatcher =
    proxy.protocol === "socks5"
      ? new Socks5ProxyAgent(proxy.server, {
          username: proxy.username ?? undefined,
          password: proxy.password ?? undefined,
          connect,
        })
      : new ProxyAgent({
          uri: proxy.server,
          token: proxy.username === null ? undefined : basicAuth(proxy.username, proxy.password ?? ""),
          // Many proxies refuse CONNECT to port 80, so plain http targets use a forwarded request.
          proxyTunnel: target.protocol === "https:",
          clientFactory: (origin) => new Pool(origin, { connect }),
        });
  return {
    dispatcher,
    destroy: async () => {
      await dispatcher.destroy();
      // The agents forget connections that are still in a SOCKS or TLS handshake.
      for (const socket of sockets) socket.destroy();
    },
  };
}

export function basicAuth(username: string, password: string): string {
  return `Basic ${Buffer.from(`${username}:${password}`, "utf8").toString("base64")}`;
}

async function readLimited(body: Dispatcher.ResponseData["body"]): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of body) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > MAX_BODY_BYTES) throw new Error(`Probe response is larger than ${MAX_BODY_BYTES} bytes`);
    chunks.push(bytes);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Finds the first valid address in `1.2.3.4`, `{"ip":"1.2.3.4"}`, `{"origin":"..."}` and similar. */
export function findIpAddress(text: string): string | null {
  for (const token of text.split(/[^0-9a-f.:]+/i)) {
    // JSON such as {"ip":"::1"} leaves stray colons around the address after splitting.
    for (const candidate of [token, token.replace(/^:(?!:)|(?<!:):$/g, "")]) {
      if (isIP(candidate) !== 0) return candidate;
    }
  }
  return null;
}
