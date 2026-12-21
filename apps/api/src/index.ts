import { createLogger } from "@pw-session-pool/core";
import { onShutdownSignal } from "@pw-session-pool/queue";
import { loadApiConfig } from "./config.js";
import { startServer } from "./server.js";

let logger = createLogger({ bindings: { service: "api" } });
try {
  const config = loadApiConfig();
  logger = createLogger({ level: config.core.logLevel, bindings: { service: "api" } });
  const server = await startServer(config, logger);
  onShutdownSignal(() => server.close(), logger);
  logger.info("API is listening", { url: server.url });
} catch (error) {
  logger.error("API could not start", { error });
  process.exitCode = 1;
}
