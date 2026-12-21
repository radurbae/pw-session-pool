import { type CoreConfig, loadCoreConfig, parseEnv } from "@pw-session-pool/core";
import { loadQueueConfig, type QueueConfig } from "@pw-session-pool/queue";
import { z } from "zod";

const envSchema = z.object({
  API_HOST: z.string().default("127.0.0.1"),
  API_PORT: z.coerce.number().int().min(0).max(65_535).default(8787),
  API_KEY: z.string().min(32, "must have at least 32 characters, for example from: openssl rand -hex 32"),
  RUN_RETENTION_DAYS: z.coerce.number().int().min(0).max(36_500).default(0),
});

export interface ApiConfig {
  core: CoreConfig;
  queue: QueueConfig;
  host: string;
  /** 0 picks a free port. */
  port: number;
  apiKey: string;
  /** Age at which finished runs are deleted. 0 keeps them forever. */
  runRetentionDays: number;
}

export function loadApiConfig(env: NodeJS.ProcessEnv = process.env): ApiConfig {
  const values = parseEnv(envSchema, env);
  return {
    core: loadCoreConfig(env),
    queue: loadQueueConfig(env),
    host: values.API_HOST,
    port: values.API_PORT,
    apiKey: values.API_KEY,
    runRetentionDays: values.RUN_RETENTION_DAYS,
  };
}
