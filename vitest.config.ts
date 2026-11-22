import { defineConfig } from "vitest/config";

// Engine and stock-pi entry. The pi-durable suites run from the fork's source: vitest.durable.config.ts.
export default defineConfig({
	test: {
		include: ["test/**/*.test.ts"],
		exclude: ["test/durable/**", "node_modules/**"],
		testTimeout: 20_000,
	},
});
