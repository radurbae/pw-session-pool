import { createHash } from "node:crypto";
import { z } from "zod";

/** Major version of the Chromium bundled with the Playwright release this repo is tested against. */
export const DEFAULT_CHROME_MAJOR = 161;

/** Common desktop layouts. Scale factors belong to their viewport, so they are picked together. */
const DESKTOP_LAYOUTS = [
  { viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 },
  { viewport: { width: 1366, height: 768 }, deviceScaleFactor: 1 },
  { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 },
  { viewport: { width: 1536, height: 864 }, deviceScaleFactor: 1.25 },
  { viewport: { width: 1600, height: 900 }, deviceScaleFactor: 1 },
  { viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 },
] as const;

export const contextConfigSchema = z.strictObject({
  /** `null` keeps the engine's own user agent, which engines such as patchright recommend. */
  userAgent: z.string().trim().min(1).max(1024).nullable(),
  viewport: z.strictObject({
    width: z.int().min(320).max(7680),
    height: z.int().min(240).max(4320),
  }),
  locale: z.string().refine(isLocale, "must be a BCP 47 language tag such as id-ID"),
  timezoneId: z.string().refine(isTimeZone, "must be an IANA time zone such as Asia/Jakarta"),
  deviceScaleFactor: z.number().min(0.5).max(4),
  colorScheme: z.enum(["light", "dark", "no-preference"]),
});

export type ContextConfig = z.infer<typeof contextConfigSchema>;

export const contextConfigOverridesSchema = contextConfigSchema.partial();
export type ContextConfigOverrides = z.infer<typeof contextConfigOverridesSchema>;

/**
 * Builds a complete browser environment from a seed. The same seed always gives the same
 * result, so a profile keeps one consistent environment for its whole life.
 */
export function generateContextConfig(seed: string, overrides: ContextConfigOverrides = {}): ContextConfig {
  const index = createHash("sha256").update(seed, "utf8").digest().readUInt32BE(0) % DESKTOP_LAYOUTS.length;
  const layout = DESKTOP_LAYOUTS[index] ?? DESKTOP_LAYOUTS[0];
  return contextConfigSchema.parse({
    userAgent: `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${DEFAULT_CHROME_MAJOR}.0.0.0 Safari/537.36`,
    viewport: layout.viewport,
    locale: "en-US",
    timezoneId: "UTC",
    deviceScaleFactor: layout.deviceScaleFactor,
    colorScheme: "light",
    ...overrides,
  });
}

function isLocale(value: string): boolean {
  try {
    return Intl.getCanonicalLocales(value).length === 1;
  } catch {
    return false;
  }
}

function isTimeZone(value: string): boolean {
  // Newer runtimes also accept offsets such as "+07:00", which Chromium rejects.
  if (!/^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/.test(value)) return false;
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: value }).resolvedOptions().timeZone.length > 0;
  } catch {
    return false;
  }
}
