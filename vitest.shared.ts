import { defaultServerConditions } from "vite";
import { defineConfig } from "vitest/config";

/**
 * Shared by every package. The `pwsp-source` condition makes workspace packages
 * resolve to their TypeScript source, so tests never run against a stale build.
 */
const conditions = ["pwsp-source", ...defaultServerConditions];

export const workspaceTestConfig = defineConfig({
  resolve: { conditions },
  ssr: { resolve: { conditions } },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    testTimeout: 15_000,
    hookTimeout: 30_000,
    // A leaked timer or socket should fail the run instead of hanging CI.
    teardownTimeout: 5_000,
  },
});
