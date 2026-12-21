import { createCipheriv, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  createLogger,
  CryptoVault,
  ProxyUnavailableError,
  REDACTED,
  redactSecrets,
  VaultConfigError,
  VaultDecryptionError,
} from "../src/index.js";
import { createVault, randomSecret } from "./helpers/core.js";

/** Flips one bit inside one base64 part of a `keyId:iv:tag:ciphertext` payload. */
function tamper(payload: string, part: 1 | 2 | 3): string {
  const parts = payload.split(":");
  const bytes = Buffer.from(parts[part] ?? "", "base64");
  bytes.writeUInt8(bytes.readUInt8(0) ^ 1, 0);
  parts[part] = bytes.toString("base64");
  return parts.join(":");
}

describe("CryptoVault", () => {
  it.each([
    ["ascii", "hello"],
    ["empty", ""],
    ["unicode", "sesi 🇮🇩 ünïcödé"],
    ["contains separators", "a:b:c:d"],
    ["large", "x".repeat(2_000_000)],
  ])("round-trips %s text", (_name, text) => {
    const vault = createVault();
    expect(vault.decrypt(vault.encrypt(text, "profile:a"), "profile:a")).toBe(text);
  });

  it("uses a fresh IV for every call", () => {
    const vault = createVault();
    const payloads = Array.from({ length: 500 }, () => vault.encrypt("same", "profile:a"));
    expect(new Set(payloads.map((payload) => payload.split(":")[1])).size).toBe(500);
    expect(new Set(payloads).size).toBe(500);
  });

  it("produces the documented keyId:iv:tag:ciphertext format", () => {
    const [keyId, iv, tag, ciphertext, ...rest] = createVault().encrypt("hello", "profile:a").split(":");
    expect(keyId).toBe("v1");
    expect(Buffer.from(iv ?? "", "base64")).toHaveLength(12);
    expect(Buffer.from(tag ?? "", "base64")).toHaveLength(16);
    expect(Buffer.from(ciphertext ?? "", "base64")).toHaveLength(5);
    expect(rest).toEqual([]);
  });

  it("reads payloads built independently with plain AES-256-GCM", () => {
    const masterKey = randomBytes(32);
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", masterKey, iv);
    cipher.setAAD(Buffer.from("profile:a", "utf8"));
    const body = Buffer.concat([cipher.update("independent", "utf8"), cipher.final()]);
    const payload = ["v1", ...[iv, cipher.getAuthTag(), body].map((part) => part.toString("base64"))].join(":");
    expect(new CryptoVault({ masterKey }).decrypt(payload, "profile:a")).toBe("independent");
  });

  it.each([
    ["iv", 1],
    ["auth tag", 2],
    ["ciphertext", 3],
  ] as const)("rejects a modified %s", (_name, part) => {
    const vault = createVault();
    const payload = vault.encrypt("secret", "profile:a");
    expect(() => vault.decrypt(tamper(payload, part), "profile:a")).toThrow(VaultDecryptionError);
  });

  it("rejects a truncated auth tag instead of verifying fewer bits", () => {
    const vault = createVault();
    const [keyId, iv, tag, ciphertext] = vault.encrypt("secret", "profile:a").split(":");
    const shortTag = Buffer.from(tag ?? "", "base64").subarray(0, 4).toString("base64");
    expect(() => vault.decrypt([keyId, iv, shortTag, ciphertext].join(":"), "profile:a")).toThrow(/malformed/);
  });

  it("rejects ciphertext moved from one profile to another", () => {
    const vault = createVault();
    const payload = vault.encrypt("session of A", "profile:profile_A");
    expect(() => vault.decrypt(payload, "profile:profile_B")).toThrow(VaultDecryptionError);
    expect(() => vault.decrypt(payload, "proxy:profile_A")).toThrow(VaultDecryptionError);
  });

  it.each(["", "v1", "v1:a:b", "v1:a:b:c:d", "v1:%%:%%:%%"])("rejects the malformed payload %j", (payload) => {
    expect(() => createVault().decrypt(payload, "profile:a")).toThrow(VaultDecryptionError);
  });

  it("refuses an empty AAD, which would leave a payload unbound", () => {
    expect(() => createVault().encrypt("secret", "")).toThrow(VaultConfigError);
  });

  it("rotates from v1 to v2 while old payloads stay readable", () => {
    const oldKey = randomBytes(32);
    const newKey = randomBytes(32);
    const oldPayload = new CryptoVault({ masterKey: oldKey }).encrypt("session", "profile:a");

    const rotated = new CryptoVault({ masterKey: newKey, keyId: "v2", previousKeys: { v1: oldKey } });
    expect(rotated.decrypt(oldPayload, "profile:a")).toBe("session");
    expect(rotated.needsRotation(oldPayload)).toBe(true);

    const newPayload = rotated.encrypt("session", "profile:a");
    expect(newPayload.startsWith("v2:")).toBe(true);
    expect(rotated.needsRotation(newPayload)).toBe(false);

    const withoutOldKey = new CryptoVault({ masterKey: newKey, keyId: "v2" });
    expect(withoutOldKey.decrypt(newPayload, "profile:a")).toBe("session");
    expect(() => withoutOldKey.decrypt(oldPayload, "profile:a")).toThrow(/key id/);
  });

  it("does not accept a payload relabelled with another key id", () => {
    const vault = new CryptoVault({ masterKey: randomBytes(32), keyId: "v2", previousKeys: { v1: randomBytes(32) } });
    const payload = vault.encrypt("secret", "profile:a").replace(/^v2:/, "v1:");
    expect(() => vault.decrypt(payload, "profile:a")).toThrow(VaultDecryptionError);
  });

  it("accepts the same key as hex, base64, base64url and Buffer", () => {
    const key = randomBytes(32);
    const payload = new CryptoVault({ masterKey: key }).encrypt("x", "profile:a");
    for (const masterKey of [key.toString("hex"), key.toString("base64"), key.toString("base64url"), ` ${key.toString("hex")}\n`]) {
      expect(new CryptoVault({ masterKey }).decrypt(payload, "profile:a")).toBe("x");
    }
  });

  it.each([
    ["16-byte hex", randomBytes(16).toString("hex")],
    ["31-byte base64", randomBytes(31).toString("base64")],
    ["33-byte base64", randomBytes(33).toString("base64")],
    ["63 hex characters", randomBytes(32).toString("hex").slice(1)],
    ["short buffer", randomBytes(8)],
    ["passphrase", "correct horse battery staple!"],
    ["empty", ""],
  ])("refuses a master key given as %s, without repeating it", (_name, masterKey) => {
    const attempt = () => new CryptoVault({ masterKey });
    expect(attempt).toThrow(VaultConfigError);
    if (typeof masterKey === "string" && masterKey !== "") {
      expect(attempt).not.toThrow(new RegExp(masterKey.replace(/[^\w]/g, ".")));
    }
  });

  it("refuses ambiguous or unusable key ids", () => {
    const masterKey = randomBytes(32);
    expect(() => new CryptoVault({ masterKey, keyId: "v:1" })).toThrow(VaultConfigError);
    expect(() => new CryptoVault({ masterKey, previousKeys: { v1: randomBytes(32) } })).toThrow(/more than once/);
  });
});

describe("redactSecrets", () => {
  const user = randomSecret("user");
  const pass = randomSecret("pass");

  it.each([
    ["proxy URL", `connect http://${user}:${pass}@10.0.0.1:8080 failed`, "connect http://[REDACTED]@10.0.0.1:8080 failed"],
    ["socks URL", `socks5://${user}:${pass}@host.test:1080`, "socks5://[REDACTED]@host.test:1080"],
    ["@ inside the password", `http://${user}:${pass}@x@host.test:80/`, "http://[REDACTED]@host.test:80/"],
    ["/ inside the password", `http://${user}:${pass}/x?#y@host.test:80`, "http://[REDACTED]@host.test:80"],
    ["password only", `redis://:${pass}@127.0.0.1:6379`, "redis://[REDACTED]@127.0.0.1:6379"],
    ["no scheme", `proxy ${user}:${pass}@host.test:80 down`, "proxy [REDACTED]@host.test:80 down"],
    ["host:port:user:pass", `using 10.0.0.1:8080:${user}:${pass}`, "using 10.0.0.1:8080:[REDACTED]"],
    ["bearer token", `sent Bearer ${pass}`, "sent Bearer [REDACTED]"],
    ["authorization header", `Authorization: Bearer ${pass}`, "Authorization: [REDACTED]"],
    ["proxy-authorization header", "Proxy-Authorization: Basic dXNlcjpwYXNzd29yZA==", "Proxy-Authorization: [REDACTED]"],
    ["digest header", `Proxy-Authorization: Digest username="${user}", response="${pass}"\nHost: a.test`, "Proxy-Authorization: [REDACTED]\nHost: a.test"],
    ["header with a custom scheme", `Authorization: ApiKey ${pass}\r\nAccept: */*`, "Authorization: [REDACTED]\r\nAccept: */*"],
    ["header without a scheme", `authorization: ${user}, ${pass}`, "authorization: [REDACTED]"],
    ["header in JSON", `{"authorization":"Digest username=\\"${user}\\", response=\\"${pass}\\"","port":80}`, `{"authorization":[REDACTED],"port":80}`],
    ["header in inspected output", `{ authorization: 'Digest response="${pass}"', port: 80 }`, "{ authorization: [REDACTED], port: 80 }"],
    ["very long header", `authorization: Bearer ${"x".repeat(9_000)} ${pass}`, "authorization: [REDACTED]"],
    ["@ before / in the password", `http://${user}:p@ss/w#${pass}@host.test:80`, "http://[REDACTED]@host.test:80"],
    ["@ and / without a scheme", `${user}:p@ss/${pass}@host.test:80 down`, "[REDACTED]@host.test:80 down"],
    ["e-mail as user, / in the password", `http://me@mail.test:${pass}/x@host.test:80`, "http://[REDACTED]@host.test:80"],
    ["quoted value that was cut off", `{"password":"${pass} and mo`, `{"password":[REDACTED]`],
    ["basic credentials", "got Basic dXNlcjpwYXNzd29yZA==", "got Basic [REDACTED]"],
    ["cookie header", `cookie: sid=${pass}; theme=dark`, "cookie: [REDACTED]"],
    ["key=value", `password=${pass}&next=1`, "password=[REDACTED]&next=1"],
    ["JSON field", `{"password":"${pass}\\"x","port":80}`, `{"password":[REDACTED],"port":80}`],
    ["prefixed key", `csrf_token: ${pass}`, "csrf_token: [REDACTED]"],
  ])("scrubs a %s", (_name, input, expected) => {
    expect(redactSecrets(input)).toBe(expected);
    expect(redactSecrets(redactSecrets(input))).toBe(expected);
  });

  it.each([
    "http://host.test:8080/path?q=1",
    "http://localhost:3000/@user/post",
    "https://site.test/a:b@c",
    "    at run (file:///app/node_modules/.pnpm/playwright@1.66.1/node_modules/playwright/index.js:10:5)",
    "    at run (/app/node_modules/.pnpm/playwright@1.66.1/node_modules/playwright/index.js:10:5)",
    "page.goto: net::ERR_PROXY_CONNECTION_FAILED at http://site.test/",
    "Basic checks passed at 12:30:45",
    "connect ECONNREFUSED 127.0.0.1:8080",
  ])("leaves harmless text alone: %s", (text) => {
    expect(redactSecrets(text)).toBe(text);
  });

  it("removes explicit secrets wherever they appear, also when encoded", () => {
    const secret = `p@ss/${pass}`;
    const text = `raw ${secret} url ${encodeURIComponent(secret)} json ${JSON.stringify({ v: secret })}`;
    const result = redactSecrets(text, { secrets: [secret, null, undefined, "ab"] });
    expect(result).toBe(`raw ${REDACTED} url ${REDACTED} json {"v":"${REDACTED}"}`);
  });

  it("returns a scrubbed copy of an error that keeps its class, code and cause", () => {
    const url = `http://${user}:${pass}@host.test:80`;
    const original = new ProxyUnavailableError(`cannot use ${url}`, { cause: new Error(`dial ${url}`) });
    Object.assign(original, { proxyPassword: pass, attempts: [url] });

    const copy = redactSecrets(original);
    expect(copy).toBeInstanceOf(ProxyUnavailableError);
    expect(copy).toMatchObject({ code: "PROXY_UNAVAILABLE", name: "ProxyUnavailableError", proxyPassword: REDACTED });
    expect(copy.stack).toContain("vault.test.ts");
    for (const text of [copy.message, copy.stack, String(copy.cause), (copy.cause as Error).stack, JSON.stringify(copy)]) {
      expect(text).not.toContain(pass);
      expect(text).not.toContain(user);
    }
    expect(original.message).toContain(pass);
  });

  it("drops sensitive fields from objects but keeps counters and flags", () => {
    const circular: Record<string, unknown> = { name: "loop" };
    circular.self = circular;
    expect(
      redactSecrets({
        host: "host.test",
        password: pass,
        nested: { apiKey: pass, storageState: { cookies: [{ value: pass }] } },
        hasCredentials: true,
        cookiesCount: 3,
        list: [`http://${user}:${pass}@host.test`],
        bytes: Buffer.from(pass),
        circular,
      }),
    ).toEqual({
      host: "host.test",
      password: REDACTED,
      nested: { apiKey: REDACTED, storageState: REDACTED },
      hasCredentials: true,
      cookiesCount: 3,
      list: ["http://[REDACTED]@host.test"],
      bytes: `[${pass.length} bytes]`,
      circular: { name: "loop", self: "[Circular]" },
    });
  });

  it("cuts an oversized error before redacting it, and keeps its stack frames", () => {
    for (const part of ["=a:", "a.", "http://a:", 'password="', "word ", "x"]) {
      const error = new Error(part.repeat(Math.ceil(1_000_000 / part.length)));
      Object.assign(error, { body: error.message });
      const startedAt = performance.now();
      const copy = redactSecrets(error);
      expect(performance.now() - startedAt).toBeLessThan(100);
      expect(copy.message.length).toBeLessThanOrEqual(4_096);
      expect(copy.message).toMatch(/… \[truncated\]$/);
      expect(copy).toHaveProperty("body", copy.message);
      expect(copy.stack).toContain("vault.test.ts");
      expect(copy.stack?.length).toBeLessThan(10_000);
    }
  });

  it("leaves no part of a credential behind where it cuts", () => {
    const spaced = "correct horse battery staple";
    const texts = [`http://${user}:${pass}@host.test`, `10.0.0.1:8080:${user}:${pass}`, `{"password":"${pass} ${pass}"}`, `via ${spaced} ok`];
    for (const text of texts) {
      for (let start = 4_096 - 120; start < 4_100; start += 1) {
        const message = `${"word ".repeat(1_000).slice(0, start - 1)} ${text} ${"tail ".repeat(100)}`;
        const result = redactSecrets(new Error(message), { secrets: [spaced] }).message;
        for (const secret of [pass, user, "correct", "horse"]) expect(result).not.toContain(secret.slice(0, 7));
      }
    }
  });

  it("stays fast on hostile input", () => {
    const hostile = ["http://a:", "a:", "password=", "Basic ", 'cookie:"\\'].map((part) => part.repeat(20_000)).join("");
    const startedAt = performance.now();
    redactSecrets(hostile);
    expect(performance.now() - startedAt).toBeLessThan(3_000);
  });

  it("keeps secrets out of every log line, including errors", () => {
    const lines: string[] = [];
    const logger = createLogger({ level: "debug", write: (line) => lines.push(line) });
    const url = `http://${user}:${pass}@host.test:80`;
    logger.debug("hidden", { id: 1n });
    logger.error(`failed for ${url}`, { error: new Error(`dial ${url}`, { cause: new Error(url) }), password: pass });

    expect(lines).toHaveLength(2);
    expect(lines.join("\n")).not.toContain(pass);
    expect(JSON.parse(lines[1] ?? "")).toMatchObject({
      level: "error",
      msg: "failed for http://[REDACTED]@host.test:80",
      password: REDACTED,
      error: { name: "Error", message: "dial http://[REDACTED]@host.test:80", cause: { name: "Error" } },
    });
  });

  it("honours the log level", () => {
    const lines: string[] = [];
    const logger = createLogger({ level: "warn", write: (line) => lines.push(line) });
    logger.info("no");
    logger.warn("yes");
    expect(lines).toHaveLength(1);
  });
});
