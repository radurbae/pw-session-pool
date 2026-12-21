import { type Logger, silentLogger } from "@pw-session-pool/core";

/** Package managers forward Ctrl+C to a child that already received it, so one press arrives twice. */
const SAME_PRESS_MS = 1_000;
/** For handles the application forgot to close. Otherwise the process ends by itself before this. */
const EXIT_GRACE_MS = 2_000;

/**
 * Runs `shutdown` on the first SIGTERM or SIGINT and lets the process end afterwards.
 * Repeating the signal gives up waiting and exits at once.
 * Returns a function that removes the signal handlers.
 */
export function onShutdownSignal(shutdown: () => Promise<void>, logger: Logger = silentLogger): () => void {
  let startedAt: number | null = null;

  const onSignal = (signal: NodeJS.Signals): void => {
    if (startedAt !== null) {
      if (performance.now() - startedAt < SAME_PRESS_MS) return;
      logger.warn("Received another signal, exiting without waiting", { signal });
      process.exit(1);
    }
    startedAt = performance.now();
    logger.info("Received a signal, shutting down", { signal });
    // The process ends either way. A stray rejection must not cut short the saving of sessions.
    process.on("unhandledRejection", (error) => logger.warn("Ignored a failure during shutdown", { error }));
    void Promise.resolve()
      .then(shutdown)
      .catch((error: unknown) => {
        logger.error("Shutdown failed", { error });
        process.exitCode = 1;
      })
      .finally(() => {
        setTimeout(() => process.exit(), EXIT_GRACE_MS).unref();
      });
  };

  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);
  return () => {
    process.off("SIGTERM", onSignal);
    process.off("SIGINT", onSignal);
  };
}
