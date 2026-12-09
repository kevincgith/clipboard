import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the Workers runtime, against the real Pool Durable
// Object and real WebSockets. Coverage (npm run coverage) is istanbul's: the
// Workers runtime has no V8 coverage to give.
export default defineConfig({
  plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" } })],
  test: {
    coverage: {
      provider: "istanbul",
      include: ["src/**"],
      reporter: [["text", { skipFull: false }], "html", "json-summary"],
    },
  },
});
