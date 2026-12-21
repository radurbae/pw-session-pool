import { type Clock, type Logger, type ProfileStore, type ProxyManager, silentLogger } from "@pw-session-pool/core";
import type { SessionQueue, WorkerStats } from "@pw-session-pool/queue";
import { Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { ApiError, createErrorHandler, errorResponse } from "./errors.js";
import { apiKeyAuth } from "./middleware/auth.js";
import { healthRoutes, metricsRoutes } from "./routes/health.js";
import { jobRoutes } from "./routes/jobs.js";
import { profileRoutes } from "./routes/profiles.js";
import { proxyRoutes } from "./routes/proxies.js";

const MAX_BODY_BYTES = 1024 * 1024;

export interface AppDependencies {
  apiKey: string;
  store: ProfileStore;
  proxyManager: Pick<ProxyManager, "probeProxy" | "resetProxy">;
  queue: Pick<SessionQueue, "enqueue" | "getJob" | "getCounts">;
  /** Rejects while Redis is unreachable. */
  pingRedis: () => Promise<unknown>;
  readWorkerStats: () => Promise<WorkerStats[]>;
  clock?: Clock;
  logger?: Logger;
}

/** Builds the control plane without opening a port or a connection. */
export function createApp(dependencies: AppDependencies): Hono {
  const logger = dependencies.logger ?? silentLogger;
  const deps = { ...dependencies, logger };
  const app = new Hono();
  app.onError(createErrorHandler(logger));
  app.notFound((c) => errorResponse(c, new ApiError(404, "NOT_FOUND", "There is no such endpoint")));
  app.use(logRequests(logger));

  // Registered before the authentication, so it is the only route that does without.
  app.route("/v1/health", healthRoutes(deps));
  app.use(apiKeyAuth(deps.apiKey));
  app.use(
    bodyLimit({
      maxSize: MAX_BODY_BYTES,
      onError: (c) => errorResponse(c, new ApiError(413, "BODY_TOO_LARGE", `The limit is ${MAX_BODY_BYTES} bytes`)),
    }),
  );
  app.route("/v1/metrics", metricsRoutes(deps));
  app.route("/v1/proxies", proxyRoutes(deps));
  app.route("/v1/profiles", profileRoutes(deps));
  app.route("/v1/jobs", jobRoutes(deps));
  return app;
}

function logRequests(logger: Logger): MiddlewareHandler {
  return async (c, next) => {
    const startedAt = performance.now();
    await next();
    c.header("Cache-Control", "no-store");
    const { method, path } = c.req;
    const level = path === "/v1/health" ? "debug" : "info";
    logger[level]("Request", {
      method,
      path,
      status: c.res.status,
      durationMs: Math.round(performance.now() - startedAt),
    });
  };
}
