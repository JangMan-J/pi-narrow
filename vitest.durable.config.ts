/**
 * Runs the pi-durable entry against the fork's SOURCE with the fork's own workspace aliases.
 * Needs a fork checkout set up with `.fork/install-tests.sh` (node_modules + build) at $PI_FORK_DIR or ../pi.
 */
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { mergeConfig } from "vite";
import { defineConfig } from "vitest/config";

const forkRoot = process.env.PI_FORK_DIR
	? resolve(process.env.PI_FORK_DIR)
	: resolve(realpathSync(new URL("./node_modules/@earendil-works/pi-durable", import.meta.url)), "../..");

export default defineConfig(async () => {
	const { default: base } = (await import(pathToFileURL(resolve(forkRoot, "vitest.base.ts")).href)) as {
		default: Record<string, unknown>;
	};
	return mergeConfig(
		base,
		defineConfig({
			resolve: {
				conditions: ["source"],
				alias: [
					{ find: /^@earendil-works\/pi-durable$/, replacement: resolve(forkRoot, "packages/durable/src/index.ts") },
					{
						find: /^@earendil-works\/pi-durable\/testing$/,
						replacement: resolve(forkRoot, "packages/durable/src/testing/index.ts"),
					},
					{
						find: /^@earendil-works\/pi-virtual-models$/,
						replacement: resolve(forkRoot, "packages/virtual-models/src/index.ts"),
					},
					{
						find: /^@earendil-works\/pi-virtual-models\/study-notes$/,
						replacement: resolve(forkRoot, "packages/virtual-models/src/study-notes.ts"),
					},
					{
						find: /^@earendil-works\/pi-virtual-models\/durable$/,
						replacement: resolve(forkRoot, "packages/virtual-models/src/durable/index.ts"),
					},
					{
						find: /^@earendil-works\/pi-virtual-models\/sliding-window$/,
						replacement: resolve(forkRoot, "packages/virtual-models/src/sliding-window/index.ts"),
					},
					{
						find: /^@earendil-works\/pi-virtual-models\/sliding-window\/node$/,
						replacement: resolve(forkRoot, "packages/virtual-models/src/sliding-window/node.ts"),
					},
				],
			},
			ssr: { resolve: { conditions: ["source"] } },
			test: { include: ["test/durable/**/*.test.ts"], environment: "node", testTimeout: 30_000 },
		}),
	);
});
