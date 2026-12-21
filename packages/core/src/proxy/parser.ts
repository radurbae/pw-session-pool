import { isIP } from "node:net";
import { z } from "zod";
import { ProxyConfigError } from "../errors.js";
import { PROXY_PROTOCOLS, type ProxyProtocol } from "../types.js";

const HOSTNAME = /^(?=.{1,253}$)[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?(?:\.[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?)*$/i;

const DEFAULT_PORTS: Record<ProxyProtocol, number> = { http: 80, https: 443, socks5: 1080 };

export const poolTagSchema = z
  .string()
  .regex(/^[A-Za-z0-9._-]{1,64}$/, "must be 1 to 64 letters, digits, dots, dashes or underscores");

const endpointShape = {
  protocol: z.enum(PROXY_PROTOCOLS),
  host: z.string().refine((host) => isIP(host) !== 0 || HOSTNAME.test(host), "must be a hostname or an IP address"),
  port: z.int().min(1).max(65_535),
  username: z.string().min(1).max(512).nullable().default(null),
  password: z.string().min(1).max(1024).nullable().default(null),
};

/** Single source of truth for what a valid proxy is, shared by the URL parser, store and API. */
export const proxyInputSchema = z
  .strictObject({
    ...endpointShape,
    label: z.string().trim().max(200).default(""),
    poolTag: poolTagSchema.default("default"),
  })
  .superRefine((proxy, ctx) => {
    if (proxy.password !== null && proxy.username === null) {
      ctx.addIssue({ code: "custom", path: ["password"], message: "requires a username" });
    }
    if (proxy.protocol === "socks5" && proxy.username !== null) {
      // Chromium cannot authenticate to SOCKS5 and Playwright refuses to try, so every
      // session on such a proxy would fail. Rejecting it here is a clearer error.
      ctx.addIssue({
        code: "custom",
        path: ["username"],
        message: "is not supported for socks5: use IP allowlisting or the provider's http endpoint",
      });
    }
  });

export type CreateProxyInput = z.input<typeof proxyInputSchema>;
export type ValidatedProxyInput = z.output<typeof proxyInputSchema>;

/** The connection part of a proxy, as written in a URL. */
export type ProxyEndpoint = Pick<ValidatedProxyInput, keyof typeof endpointShape>;

/**
 * Parses `http://user:pass@host:port`, `https://...` or `socks5://...`. Reserved characters
 * in credentials must be percent-encoded. Error messages never repeat the input.
 */
export function parseProxyUrl(input: string): ProxyEndpoint {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new ProxyConfigError("Proxy URL is malformed. Expected protocol://user:pass@host:port");
  }

  const protocol = PROXY_PROTOCOLS.find((candidate) => url.protocol === `${candidate}:`);
  if (protocol === undefined) {
    throw new ProxyConfigError(`Proxy URL must start with ${PROXY_PROTOCOLS.map((p) => `${p}://`).join(", ")}`);
  }
  if ((url.pathname !== "" && url.pathname !== "/") || url.search !== "" || url.hash !== "") {
    throw new ProxyConfigError(
      "Proxy URL must not contain a path, query or fragment. Percent-encode / ? and # inside credentials",
    );
  }

  const { label: _label, poolTag: _poolTag, ...endpoint } = validateProxyInput({
    protocol,
    host: url.hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase(),
    // URL drops a port that equals the protocol's default, so http://host:80 arrives without one.
    port: url.port === "" ? DEFAULT_PORTS[protocol] : Number(url.port),
    username: decodeCredential(url.username),
    password: decodeCredential(url.password),
  });
  return endpoint;
}

/** Validates proxy settings and reports every problem by field name, without the values. */
export function validateProxyInput(input: CreateProxyInput): ValidatedProxyInput {
  const result = proxyInputSchema.safeParse(input);
  if (result.success) return result.data;
  const problems = result.error.issues.map((issue) => `${issue.path.join(".") || "proxy"} ${issue.message}`);
  throw new ProxyConfigError(`Invalid proxy: ${problems.join("; ")}`);
}

/** `protocol://host:port` without credentials. Safe to log. */
export function formatProxyServer(proxy: { protocol: ProxyProtocol; host: string; port: number }): string {
  const host = isIP(proxy.host) === 6 ? `[${proxy.host}]` : proxy.host;
  return `${proxy.protocol}://${host}:${proxy.port}`;
}

function decodeCredential(encoded: string): string | null {
  if (encoded === "") return null;
  try {
    return decodeURIComponent(encoded);
  } catch {
    throw new ProxyConfigError("Proxy URL credentials must be percent-encoded, for example %25 for a percent sign");
  }
}
