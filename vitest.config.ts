import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    restoreMocks: true,
    testTimeout: 15_000,
    hookTimeout: 30_000,
    // Integration files share one PostgreSQL database and truncate between
    // tests; running files in parallel would let them delete each other's data.
    fileParallelism: false,
  },
});
