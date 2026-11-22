/**
 * Runs the pi-durable entry against the fork's SOURCE with the fork's own workspace aliases.
 * Needs a fork checkout set up with `.fork/install-tests.sh` (node_modules + build) next to this repo (../pi).
 */
import { mergeConfig } from "vite";
import { defineConfig } from "vitest/config";
// Static so vite bundles it and resolves `vitest` from this repo.
import base from "../pi/vitest.base.ts";

export default mergeConfig(
	base,
	defineConfig({
		resolve: {
			conditions: ["source"],
			alias: [
				{ find: /^@earendil-works\/pi-durable$/, replacement: new URL("../pi/packages/durable/src/index.ts", import.meta.url).pathname },
				{ find: /^@earendil-works\/pi-durable\/testing$/, replacement: new URL("../pi/packages/durable/src/testing/index.ts", import.meta.url).pathname },
			],
		},
		ssr: { resolve: { conditions: ["source"] } },
		test: { include: ["test/durable/**/*.test.ts"], environment: "node", testTimeout: 30_000 },
	}),
);
