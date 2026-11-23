import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 10000,
    execArgv: ["--disable-warning=ExperimentalWarning"], // node:sqlite is still flagged experimental on Node 22
  },
});
