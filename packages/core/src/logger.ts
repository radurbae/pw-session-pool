import { redactSecrets } from "./crypto/redact.js";

export const LOG_LEVELS = ["debug", "info", "warn", "error", "silent"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];
export type LogFields = Readonly<Record<string, unknown>>;

export interface Logger {
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
}

export interface LoggerOptions {
  level?: LogLevel;
  /** Added to every line, for example `{ service: "api" }`. */
  bindings?: LogFields;
  write?: (line: string) => void;
}

/** JSON lines on stdout. Every message and field passes through `redactSecrets`. */
export function createLogger(options: LoggerOptions = {}): Logger {
  const threshold = LOG_LEVELS.indexOf(options.level ?? "info");
  const write = options.write ?? ((line: string) => void process.stdout.write(`${line}\n`));

  const log = (level: Exclude<LogLevel, "silent">) => (message: string, fields?: LogFields) => {
    if (LOG_LEVELS.indexOf(level) < threshold) return;
    const entry = redactSecrets({ ...options.bindings, ...fields });
    write(
      JSON.stringify(
        { time: new Date().toISOString(), level, msg: redactSecrets(message), ...Object(entry) },
        serializeSpecialValues,
      ),
    );
  };

  return { debug: log("debug"), info: log("info"), warn: log("warn"), error: log("error") };
}

export const silentLogger: Logger = createLogger({ level: "silent" });

/** A logger that adds the same fields to every line. Fields passed per call win. */
export function bindLogger(logger: Logger, bindings: LogFields): Logger {
  const bind = (level: keyof Logger) => (message: string, fields?: LogFields) =>
    logger[level](message, { ...bindings, ...fields });
  return { debug: bind("debug"), info: bind("info"), warn: bind("warn"), error: bind("error") };
}

function serializeSpecialValues(_key: string, value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (!(value instanceof Error)) return value;
  return {
    name: value.name,
    message: value.message,
    ...("code" in value ? { code: value.code } : {}),
    stack: value.stack,
    ...(value.cause === undefined ? {} : { cause: value.cause }),
  };
}
