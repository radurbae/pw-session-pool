export const REDACTED = "[REDACTED]";

const MAX_DEPTH = 8;
/** Shorter values would match ordinary words. Structured forms are still caught by pattern. */
const MIN_EXPLICIT_SECRET_LENGTH = 4;
/** Longest message or stack kept of an error. Cut before the patterns run, which bounds their cost. */
const MAX_ERROR_TEXT_LENGTH = 4_096;
/** How far a cut moves back to the start of a word. Longer than any credential the patterns know. */
const MAX_WORD_LENGTH = 2_048;
const TRUNCATED = "… [truncated]";

export interface RedactOptions {
  /** Exact values to remove wherever they appear, such as the password of the proxy in use. */
  secrets?: Iterable<string | null | undefined>;
}

/*
 * Every quantifier is bounded, so cost stays linear even on page content a hostile site
 * managed to get into an error message. `(?!\[REDACTED\])` keeps redaction idempotent.
 * Closing quotes are optional, because text that was cut may have lost them.
 */
const KEY_NAME = String.raw`[\w.-]{0,64}(?:passw(?:or)?d|passphrase|pwd|secret|token|api[_-]?key|master[_-]?key|credential)[\w-]{0,32}`;
const VALUE = String.raw`(?!["']?\[REDACTED\])(?:"(?:\\.|[^"\\]){0,8192}"?|'(?:\\.|[^'\\]){0,8192}'?|[^\s"',;&})\]]{1,8192})`;

const PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  // cookie: a=b; c=d or authorization: Digest a="b", c="d" (whole header line, whatever the
  // scheme), and "cookie":"a=b" (just the quoted string)
  [
    /(\b(?:(?:set-)?cookie|(?:proxy-)?authorization)["']?\s{0,4}[:=]\s{0,4})(?!\s{0,4}["']?\[REDACTED\])(?:"(?:\\.|[^"\\]){0,8192}"|'(?:\\.|[^'\\]){0,8192}'|[^\r\n]+)/gi,
    `$1${REDACTED}`,
  ],
  [/\b(bearer\s{1,4})[A-Za-z0-9._~+/=-]{6,8192}/gi, `$1${REDACTED}`],
  // "Basic" followed by something that looks like base64 rather than an English word.
  [
    /\b([Bb]asic\s{1,4})(?=[A-Za-z0-9+/]{0,8192}(?:[a-z][A-Z]|[0-9]|=))[A-Za-z0-9+/]{8,8192}={0,2}/g,
    `$1${REDACTED}`,
  ],
  // scheme://user:pass@host with an unencoded / ? or # in the password. Goes up to the last @ of
  // the word, since the password may contain more of them. The lookahead skips real
  // host:port/path@x URLs. Runs first: the next pattern would stop at an @ before the slash.
  [
    /\b([a-z][a-z0-9+.-]{1,31}:\/\/)(?!\[REDACTED\])[^\s/?#:"'`<>\\]{1,256}:(?!\d{1,5}(?:[/?#\s"'`<>]|$))[^\s"'`<>\\]{1,1024}@(?=[\w[])/gi,
    `$1${REDACTED}@`,
  ],
  // scheme://user:pass@host
  [/\b([a-z][a-z0-9+.-]{1,31}:\/\/)[^\s/?#"'`<>\\]{1,2048}@/gi, `$1${REDACTED}@`],
  // user:pass@host without a scheme. Skips "file:///...pkg@1.0.0/..." frames in stack traces.
  [
    /(^|[\s"'`(=,[{<>|])[^\s:@/\\"'`()=,[\]{}<>|]{1,256}:(?![\\/])[^\s"'`<>]{1,1024}@(?=[\w[])/gi,
    `$1${REDACTED}@`,
  ],
  // host:port:user:pass, the other format proxy vendors hand out.
  [
    /\b((?:\d{1,3}\.){3}\d{1,3}|(?:[a-z0-9-]{1,63}\.){1,8}[a-z]{2,63}):(\d{2,5}):[^\s:@/"'`<>,;)\]}]{1,256}:[^\s:@"'`<>,;)\]}]{1,1024}/gi,
    `$1:$2:${REDACTED}`,
  ],
  [new RegExp(String.raw`((["']?)\b${KEY_NAME}\2\s{0,4}[:=]\s{0,4})${VALUE}`, "gi"), `$1${REDACTED}`],
];

const SENSITIVE_KEY =
  /passw(?:or)?d|passphrase|pwd|secret|token|api[_-]?key|master[_-]?key|authorization|cookie|credential|username|storage[_-]?state/i;

/**
 * Removes credentials from anything about to be logged, stored or returned.
 *
 * Strings are scrubbed by pattern (proxy URLs, bearer tokens, cookies, `password=...`).
 * Errors come back as a copy that keeps its class, with message, stack and cause scrubbed.
 * Text in them is cut to 4096 characters first, since a site can put a whole page into an error.
 * Objects are copied, and values under sensitive keys are dropped entirely.
 */
export function redactSecrets(value: string, options?: RedactOptions): string;
export function redactSecrets(value: Error, options?: RedactOptions): Error;
export function redactSecrets(value: unknown, options?: RedactOptions): unknown;
export function redactSecrets(value: unknown, options: RedactOptions = {}): unknown {
  return redactValue(value, compileSecrets(options.secrets), []);
}

function redactValue(value: unknown, secrets: Secrets | null, ancestors: readonly object[]): unknown {
  if (typeof value === "string") return redactString(value, secrets);
  if (typeof value !== "object" || value === null) return value;
  if (ancestors.includes(value)) return "[Circular]";
  if (ancestors.length >= MAX_DEPTH) return "[Truncated]";

  const path = [...ancestors, value];
  if (value instanceof Error) return redactError(value, secrets, path);
  if (value instanceof Date) return value;
  if (value instanceof URL) return redactString(value.href, secrets);
  if (ArrayBuffer.isView(value)) return `[${value.byteLength} bytes]`;
  if (Array.isArray(value)) return value.map((item) => redactValue(item, secrets, path));
  if (value instanceof Map) return redactEntries(value.entries(), secrets, path);
  if (value instanceof Set) return [...value].map((item) => redactValue(item, secrets, path));
  return redactEntries(Object.entries(value), secrets, path);
}

function redactEntries(
  entries: Iterable<readonly [unknown, unknown]>,
  secrets: Secrets | null,
  path: readonly object[],
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [rawKey, value] of entries) {
    const key = String(rawKey);
    // Numbers and booleans pass, so fields like cookiesCount and hasCredentials stay useful.
    const isOpaque = typeof value === "string" || (typeof value === "object" && value !== null);
    result[redactString(key, secrets)] =
      isOpaque && SENSITIVE_KEY.test(key) ? REDACTED : redactValue(value, secrets, path);
  }
  return result;
}

function redactError(error: Error, secrets: Secrets | null, path: readonly object[]): Error {
  const copy = new Error(redactErrorText(error.message, secrets));
  Object.setPrototypeOf(copy, Object.getPrototypeOf(error));

  for (const key of Object.getOwnPropertyNames(error)) {
    if (key === "message" || key === "stack") continue;
    const descriptor = Object.getOwnPropertyDescriptor(error, key);
    if (descriptor === undefined || !("value" in descriptor)) continue;
    Object.defineProperty(copy, key, {
      ...descriptor,
      value:
        typeof descriptor.value === "string" && SENSITIVE_KEY.test(key)
          ? REDACTED
          : typeof descriptor.value === "string"
            ? redactErrorText(descriptor.value, secrets)
            : redactValue(descriptor.value, secrets, path),
    });
  }

  Object.defineProperty(copy, "stack", {
    value: error.stack === undefined ? undefined : redactStack(error.stack, error.message, secrets),
    writable: true,
    configurable: true,
    enumerable: false,
  });
  return copy;
}

/** The stack repeats the message, so a long one is cut by itself and the frames are kept. */
function redactStack(stack: string, message: string, secrets: Secrets | null): string {
  const start = message.length > MAX_ERROR_TEXT_LENGTH ? stack.indexOf(message) : -1;
  if (start === -1) return redactErrorText(stack, secrets);
  const frames = stack.slice(start + message.length);
  return stack.slice(0, start) + redactErrorText(message, secrets) + redactErrorText(frames, secrets);
}

function redactErrorText(text: string, secrets: Secrets | null): string {
  if (text.length <= MAX_ERROR_TEXT_LENGTH) return redactString(text, secrets);
  return redactString(text.slice(0, findSafeCut(text, secrets)), secrets) + TRUNCATED;
}

/** Where to cut without leaving the first part of a credential behind, which no pattern matches. */
function findSafeCut(text: string, secrets: Secrets | null): number {
  const limit = MAX_ERROR_TEXT_LENGTH - TRUNCATED.length;
  let end = limit;
  while (end > limit - MAX_WORD_LENGTH && !/\s/.test(text.charAt(end - 1))) end -= 1;
  if (secrets === null) return end;
  // Known secrets may contain spaces.
  for (const match of text.slice(0, end + secrets.maxLength).matchAll(secrets.pattern)) {
    if (match.index < end && match.index + match[0].length > end) return match.index;
  }
  return end;
}

function redactString(text: string, secrets: Secrets | null): string {
  let result = secrets === null ? text : text.replace(secrets.pattern, REDACTED);
  for (const [pattern, replacement] of PATTERNS) {
    result = result.replace(pattern, replacement);
  }
  return result;
}

interface Secrets {
  pattern: RegExp;
  maxLength: number;
}

function compileSecrets(secrets: RedactOptions["secrets"]): Secrets | null {
  const variants = new Set<string>();
  for (const secret of secrets ?? []) {
    if (secret === null || secret === undefined || secret.length < MIN_EXPLICIT_SECRET_LENGTH) continue;
    variants.add(secret);
    variants.add(encodeURIComponent(secret));
    variants.add(JSON.stringify(secret).slice(1, -1));
  }
  if (variants.size === 0) return null;
  // Longest first, so a secret that contains another one is removed as a whole.
  const ordered = [...variants].sort((a, b) => b.length - a.length);
  return { pattern: new RegExp(ordered.map(escapeRegExp).join("|"), "g"), maxLength: ordered[0]?.length ?? 0 };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}
