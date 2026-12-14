import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	createModels,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	type Message,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { withVirtualModelRouting } from "@earendil-works/pi-virtual-models";
import {
	createRegistry,
	defineExtension,
	defineTool,
	Harness,
	MemoryStorage,
	ResetEntry,
	ToolResultEntry,
	UsageDoc,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { BatonStateDoc } from "@earendil-works/pi-virtual-models/durable";
import { obj, str } from "@earendil-works/pi-schema";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { narrowDurable } from "../../durable.ts";
import { sha256Hex, swapErrorPct } from "../../src/engine/index.ts";

const ctx = BACKGROUND_CONTEXT;
beforeEach(() => {
	const dir = mkdtempSync(join(tmpdir(), "narrow-prompt-"));
	vi.stubEnv("PI_CODING_AGENT_DIR", dir);
	return () => {
		vi.unstubAllEnvs();
		rmSync(dir, { recursive: true, force: true });
	};
});
// The faux provider reports usage as ceil(prompt chars / 4); it ignores any usage a test scripts. So context
// grows by real message size: ~6k tokens per FILLER message.
const FILLER = "x".repeat(24_000);
const BIG = "x".repeat(120_000); // ~30k tokens in one message

const text = (m: Message | undefined): string => {
	if (!m) return "";
	if (typeof m.content === "string") return m.content;
	return (m.content as Array<{ type: string; text?: string }>).map((b) => (b.type === "text" ? (b.text ?? "") : "")).join("\n");
};
const isBaton = (c: TranscriptContext) => text(c.messages.at(-1)).startsWith("Write the handoff");

async function setup(config: Record<string, unknown>, extraTools: unknown[] = []) {
	const faux = fauxProvider({ provider: "p", models: [{ id: "m1", contextWindow: 1_000_000, maxTokens: 8_000 }] });
	const models = createModels();
	models.setProvider(faux.provider);
	const target = models.getModel("p", "m1")!;

	const narrow = narrowDurable({
		target,
		dbPath: ":memory:",
		config: { softCeilingTokens: 16_000, hardCeilingTokens: 60_000, keepRecentTokens: 8_000, ...config },
	});
	const routed = withVirtualModelRouting(models, { models: [narrow.virtualModel] });
	const registry = createRegistry();
	registry.install(narrow.extension);
	if (extraTools.length > 0) registry.install(defineExtension({ name: "app-tools", tools: extraTools as never }));

	return { faux, models, routed, registry, narrow, wires: [] as TranscriptContext[], helperCalls: { n: 0 } };
}

/** Each non-helper request gets the next scripted reply; the baton helper is answered by prompt content. */
function scripted(s: Awaited<ReturnType<typeof setup>>, replies: Array<() => ReturnType<typeof fauxAssistantMessage>>) {
	let n = 0;
	const respond = (c: TranscriptContext) => {
		if (isBaton(c)) {
			s.helperCalls.n += 1;
			return fauxAssistantMessage("- the user is migrating a sliding window onto pi-durable");
		}
		s.wires.push(c);
		return replies[Math.min(n++, replies.length - 1)]!();
	};
	s.faux.setResponses(Array.from({ length: 60 }, () => respond));
}

const settle = () => new Promise<void>(resolve => setImmediate(resolve));

async function send(root: Awaited<ReturnType<Harness["root"]>>, content: string) {
	await (await root.submit({ type: "input", content }, ctx)).wait(ctx);
	await root.waitForIdle(ctx);
}

const history = async (root: Awaited<ReturnType<Harness["root"]>>) => (await root.entries({ order: "ascending" }, 200, undefined, ctx)).items;

describe("pi-narrow on pi-durable", () => {
	it("forks the durable foreground prefix and removes old reasoning only when the reset takes effect", async () => {
		const s = await setup({ keepRecentTokens: 20_000 });
		const requests: { messages: Message[]; sessionId?: string; fork?: boolean }[] = [];
		const pending = Promise.withResolvers<ReturnType<typeof fauxAssistantMessage>>();
		s.faux.setResponses(Array.from({ length: 12 }, () => (context, options) => {
			requests.push({ messages: context.messages, sessionId: options?.sessionId, fork: options?.disableContinuation });
			if (isBaton(context)) return pending.promise;
			return fauxAssistantMessage([{ type: "thinking", thinking: "signed before reset" }, { type: "text", text: FILLER }]);
		}));
		const harness = await Harness.open(new MemoryStorage(), { models: s.routed, registry: s.registry }, ctx);
		harness.resume();
		try {
			const root = await harness.root(ctx, { agent: { model: s.narrow.selection } });
			await send(root, "anchor" + FILLER);
			await send(root, "aged" + FILLER);
			await send(root, "current" + FILLER);
			const fork = requests.find(r => r.fork);
			expect(fork).toBeDefined();
			const foreground = requests.filter(r => !r.fork);
			expect(foreground).toHaveLength(3);
			expect(fork!.sessionId).toBe(foreground[2]!.sessionId);
			expect(fork!.messages.slice(0, -1)).toEqual(foreground[2]!.messages);
			expect(JSON.stringify(fork!.messages)).toContain("signed before reset");
			pending.resolve(fauxAssistantMessage("Single handoff"));
			await settle();
			await send(root, "correction");
			const after = requests.at(-1)!.messages;
			expect(after.filter(m => m.role === "user").map(m => text(m).slice(0, 10))).toEqual([
				"anchorxxxx", "Single han", "currentxxx", "correction",
			]);
			expect(JSON.stringify(after)).not.toContain("signed before reset");
			expect(after.filter(m => m.role === "assistant").map(text)).toEqual([FILLER]);
			expect((await history(root)).some(e => JSON.stringify(e.model ?? []).includes("signed before reset"))).toBe(true);
		} finally {
			await harness.close(ctx);
			s.narrow.close();
		}
	});

	it("prepares a synthesis at the soft ceiling and swaps at a later run start with one atomic reset", async () => {
		const s = await setup({ keepTail: true, keepRecentTokens: 8_000 });
		let reply = 0;
		scripted(s, [() => fauxAssistantMessage(`REPLY-${++reply} ${FILLER}`)]);

		const harness = await Harness.open(new MemoryStorage(), { models: s.routed, registry: s.registry }, ctx);
		harness.resume();
		const root = await harness.root(ctx, { agent: { model: s.narrow.selection } });

		await send(root, `UNO ${FILLER}`); // prompt ~6k
		await send(root, `DOS ${FILLER}`); // prompt ~18k: over the soft ceiling
		expect(s.narrow.inspect(root.id).lastUsageTokens).toBeGreaterThan(16_000);

		await send(root, `TRES ${FILLER}`); // run start sees >=soft: the helper starts in the background
		await settle();
		expect(s.narrow.inspect(root.id).note).toMatch(/^ready/);
		expect(s.helperCalls.n).toBe(1);

		await send(root, `CUATRO ${FILLER}`); // run start: the staged baton lands as one reset

		// the fourth request: anchor first, then the handoff, then only what the digest does not cover
		const wire = s.wires[3]!.messages;
		const users = wire.filter((m) => m.role === "user").map(text);
		expect(wire.find((m) => m.role === "user")).toEqual(s.wires[0]!.messages.find((m) => m.role === "user"));
		expect(users[0]).toContain("UNO"); // anchorUser0: the first user message never changes
		expect(users[1]).not.toContain("Conversational Prose Digest");
		expect(users[1]).toContain("migrating a sliding window onto pi-durable");
		expect(users.at(-1)).toContain("CUATRO");
		expect(users.some((u) => u.startsWith("DOS"))).toBe(false); // aged out into the digest
		expect(users.some((u, i) => i > 0 && u.startsWith("UNO"))).toBe(false);
		expect(wire.some((m) => m.role === "assistant" && text(m).startsWith("REPLY-3"))).toBe(true); // the verbatim tail
		expect(wire.some((m) => m.role === "assistant" && text(m).startsWith("REPLY-1"))).toBe(false);

		// persisted in the substrate: epoch, anchor, summary, and exactly one ResetEntry
		const baton = await harness.snapshot(BatonStateDoc, root.id, ctx);
		expect(baton?.epoch).toBe(1);
		expect(text(baton?.anchorUser0 as never)).toContain("UNO");
		expect(baton?.handoffSummary).toBe(users[1]);
		expect((await history(root)).filter((e) => ResetEntry.is(e))).toHaveLength(1);

		// helper spend is attributed in the usage ledger, not hidden
		const usageDoc = await harness.snapshot(UsageDoc, root.id, ctx);
		expect(Object.keys(usageDoc?.sidecars ?? {}).some((k) => k.startsWith("baton:"))).toBe(true);

		// the prediction is checked against what the provider reported for the first request after the swap
		const probe = s.narrow.inspect(root.id).probe!;
		expect(probe.epoch).toBe(1);
		expect(probe.actual).toBeGreaterThan(0);
		expect(Math.abs(swapErrorPct(probe)!)).toBeLessThanOrEqual(10);
		expect(probe.estimated).toBeLessThan(s.narrow.inspect(root.id).lastUsageTokens! + 12_000); // not the pre-swap size

		await harness.close(ctx);
		s.narrow.close();
	});

	it("a burst past the hard ceiling swaps with zero helper calls", async () => {
		const s = await setup({ keepTail: false, softCeilingTokens: 16_000, hardCeilingTokens: 28_000 });
		scripted(s, [() => fauxAssistantMessage("ok")]);

		const harness = await Harness.open(new MemoryStorage(), { models: s.routed, registry: s.registry }, ctx);
		harness.resume();
		const root = await harness.root(ctx, { agent: { model: s.narrow.selection } });

		await send(root, "UNO small anchor");
		await send(root, `aged ${BIG}`); // one ~30k-token prompt: past the hard ceiling
		await send(root, "DOS short"); // run start: deterministic fallback swap

		const users = s.wires[2]!.messages.filter((m) => m.role === "user").map(text);
		expect(users[0]).toContain("UNO");
		expect(users[1]).toContain("burst-fallback");
		expect(users.at(-1)).toContain("DOS");
		expect(s.helperCalls.n).toBe(0);
		const usageDoc = await harness.snapshot(UsageDoc, root.id, ctx);
		expect(Object.keys(usageDoc?.sidecars ?? {}).some((k) => k.startsWith("baton:"))).toBe(false);
		expect((await harness.snapshot(BatonStateDoc, root.id, ctx))?.epoch).toBe(1);

		await harness.close(ctx);
		s.narrow.close();
	});

	it.each([28_000, 60_000])("keeps a large first user verbatim and defers work until another cut pays off (hard %i)", async (hardCeilingTokens) => {
		const s = await setup({ keepTail: false, hardCeilingTokens });
		scripted(s, [() => fauxAssistantMessage("ok")]);
		const harness = await Harness.open(new MemoryStorage(), { models: s.routed, registry: s.registry }, ctx);
		harness.resume();
		try {
			const root = await harness.root(ctx, { agent: { model: s.narrow.selection } });
			await send(root, `first ${BIG}`);
			await send(root, "one short follow-up");
			await send(root, "another short follow-up");
			expect(s.narrow.inspect(root.id)).toMatchObject({ epoch: 0, note: expect.stringContaining("holding window") });
			expect(s.helperCalls.n).toBe(0);

			await send(root, `aged ${FILLER}`);
			const before = s.narrow.inspect(root.id).lastUsageTokens!;
			await send(root, "enough older history to reclaim");
			await settle();
			await send(root, "continue");
			await send(root, "stay warm");
			const state = s.narrow.inspect(root.id);
			expect(state.epoch).toBe(1);
			expect(state.lastUsageTokens!).toBeLessThan(before - 4_000);
			expect(s.helperCalls.n).toBe(hardCeilingTokens === 28_000 ? 0 : 1);
			const firstUser = s.wires[0]!.messages.find((m) => m.role === "user");
			for (const wire of s.wires) expect(wire.messages.find((m) => m.role === "user")).toEqual(firstUser);
		} finally {
			await harness.close(ctx);
			s.narrow.close();
		}
	});

	it("only narrows conversations selecting its virtual model and releases staged reads when switching away", async () => {
		const file = "file contents\n".repeat(1_000);
		const read = defineTool({
			name: "read", description: "Read a file", parameters: obj({ path: str() }),
			execute: async () => ({ output: [{ type: "text", text: file }] }),
		});
		const s = await setup({ keepTail: false, hardCeilingTokens: 28_000 }, [read]);
		const physical = { provider: "p", modelId: "m1" };
		const other = { ...s.narrow.virtualModel, id: "other" };
		const routed = withVirtualModelRouting(s.models, { models: [s.narrow.virtualModel, other] });
		const answer = () => fauxAssistantMessage("done");
		const callRead = () => fauxAssistantMessage([fauxToolCall("read", { path: "fixture.txt" })], { stopReason: "toolUse" });
		scripted(s, [answer, answer, callRead, answer, answer, callRead, answer, answer, answer]);
		const harness = await Harness.open(new MemoryStorage(), { models: routed, registry: s.registry }, ctx);
		harness.resume();
		try {
			const root = await harness.root(ctx, { agent: { model: physical } });
			await send(root, "small anchor");
			await send(root, `large history ${BIG}`);
			await send(root, "read in the physical model");
			const entries = await history(root);
			expect(text(entries.find((e) => ToolResultEntry.is(e))?.model?.[0])).toBe(file);
			await root.configure({ model: { provider: other.provider, modelId: other.id } }, ctx);
			await send(root, "continue in another virtual model");
			expect((await history(root)).filter((e) => ResetEntry.is(e))).toHaveLength(0);
			expect(s.narrow.inspect(root.id)).toMatchObject({ lastUsageTokens: undefined, ledger: { turnCount: 0, filesRead: [] } });

			await root.configure({ model: s.narrow.selection }, ctx);
			await send(root, "read in narrow");
			expect(s.narrow.inspect(root.id)).toMatchObject({ epoch: 1, stagedSlices: 1 });
			expect(text(s.wires.at(-1)!.messages.at(-1))).toContain("narrow_working_slice");
			await root.configure({ model: physical }, ctx);
			await send(root, "back to physical");
			expect(s.narrow.inspect(root.id).stagedSlices).toBe(0);
			await root.configure({ model: s.narrow.selection }, ctx);
			await send(root, "narrow again");
			expect(text(s.wires.at(-1)!.messages.at(-1))).toBe("narrow again");
		} finally {
			await harness.close(ctx);
			s.narrow.close();
		}
	});

	it("resumes from the persisted model selection and preserves the original anchor across reopening", async ({ onTestFinished }) => {
		const dir = mkdtempSync(join(tmpdir(), "narrow-durable-restart-"));
		onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
		const path = join(dir, "session.sqlite");
		const config = { keepTail: false, hardCeilingTokens: 28_000 };
		const first = await setup(config);
		scripted(first, [() => fauxAssistantMessage("ok")]);
		const h1 = await Harness.open(await openNodeSqliteStorage(path), { models: first.routed, registry: first.registry }, ctx);
		h1.resume();
		const opened = await h1.root(ctx, { agent: { model: first.narrow.selection } });
		try {
			await send(opened, "original anchor");
			await send(opened, BIG);
			await send(opened, "first useful reset");
			expect(first.narrow.inspect(opened.id).epoch).toBe(1);
			await opened.configure({ model: { provider: "p", modelId: "m1" } }, ctx);
			await send(opened, BIG);
		} finally {
			await h1.close(ctx);
			first.narrow.close();
		}

		const next = await setup(config);
		scripted(next, [() => fauxAssistantMessage("ok")]);
		const h2 = await Harness.open(await openNodeSqliteStorage(path), { models: next.routed, registry: next.registry }, ctx);
		h2.resume();
		try {
			const reopened = (await h2.conversation(opened.id, ctx))!;
			await send(reopened, "continue the physical model");
			expect((await h2.snapshot(BatonStateDoc, opened.id, ctx))?.epoch).toBe(1);
			expect(next.narrow.inspect(opened.id).lastUsageTokens).toBeUndefined();
			await reopened.configure({ model: next.narrow.selection }, ctx);
			await send(reopened, "narrow the accumulated history");
			expect(next.narrow.inspect(opened.id).epoch).toBe(2);
			expect(next.wires.at(-1)!.messages.find((m) => m.role === "user")).toEqual(first.wires[0]!.messages.find((m) => m.role === "user"));
		} finally {
			await h2.close(ctx);
			next.narrow.close();
		}
	});

	it.each(["model switch", "external reset"])("records a completed helper once when its cut becomes obsolete (%s)", async (change) => {
		const s = await setup({});
		scripted(s, [() => fauxAssistantMessage(FILLER)]);
		const harness = await Harness.open(new MemoryStorage(), { models: s.routed, registry: s.registry }, ctx);
		harness.resume();
		try {
			const root = await harness.root(ctx, { agent: { model: s.narrow.selection } });
			for (const label of ["one", "two", "three"]) await send(root, label + FILLER);
			await settle();
			expect(s.narrow.inspect(root.id).note).toMatch(/^ready/);
			if (change === "model switch") {
				await root.configure({ model: { provider: "p", modelId: "m1" } }, ctx);
			} else {
				const entry = { kind: "app.reset", head: "self" as const, model: [{ role: "user" as const, content: "fresh context", timestamp: 10 }] };
				await (await root.submit({ type: "write", entry }, ctx)).wait(ctx);
			}
			await send(root, "continue with the replacement");
			const usage = (await harness.snapshot(UsageDoc, root.id, ctx))?.sidecars;
			expect(usage?.["baton:p/m1"]?.totalTokens).toBeGreaterThan(0);
			await send(root, "next turn");
			expect((await harness.snapshot(UsageDoc, root.id, ctx))?.sidecars).toEqual(usage);
			expect((await history(root)).filter((e) => ResetEntry.is(e))).toHaveLength(0);
			expect(s.helperCalls.n).toBe(1);
		} finally {
			await harness.close(ctx);
			s.narrow.close();
		}
	});

	it.each([1, 2])("spills before commit, stages for %i requests, and recalls exact lines", async (sliceTtlTurns) => {
		const bigFile = Array.from({ length: 400 }, (_, i) => (i % 80 === 0 ? `export function fn${i}() {` : `  return ${i}; // ${"y".repeat(40)}`)).join("\n");
		const ref = sha256Hex(bigFile).slice(0, 12);
		const read = defineTool({
			name: "read",
			description: "Read a file",
			parameters: obj({ path: str() }),
			execute: async () => ({ output: [{ type: "text", text: bigFile }] }),
		});
		const s = await setup({ sliceTtlTurns }, [read]);
		scripted(s, [
			() => fauxAssistantMessage([fauxToolCall("read", { path: "src/big.ts" })], { stopReason: "toolUse" }),
			() => fauxAssistantMessage([fauxToolCall("recall", { ref, startLine: 81, endLine: 82 })], { stopReason: "toolUse" }),
			() => fauxAssistantMessage("done"),
		]);

		const harness = await Harness.open(new MemoryStorage(), { models: s.routed, registry: s.registry }, ctx);
		harness.resume();
		const root = await harness.root(ctx, { agent: { model: s.narrow.selection } });
		await send(root, "read the file");

		const results = (await history(root)).filter((e) => ToolResultEntry.is(e));
		const readResult = text(results[0]?.model?.[0]);
		expect(readResult.length).toBeLessThan(bigFile.length / 4); // history holds the preview, never the 400 lines
		expect(readResult).toContain(`ref:${ref}`);
		expect(readResult).toContain("fn80");
		expect(readResult).not.toContain("return 399;");

		// the continuation request carried the full text as an ephemeral tail, never in history
		expect(text(s.wires[1]!.messages.at(-1))).toContain("narrow_working_slice");
		expect(text(s.wires[1]!.messages.at(-1))).toContain("return 399;");
		expect(text(s.wires[2]!.messages.at(-1)).includes("narrow_working_slice")).toBe(sliceTtlTurns === 2);
		await send(root, "after expiry");
		expect(s.narrow.inspect(root.id).stagedSlices).toBe(0);
		expect(text(s.wires[3]!.messages.at(-1))).toBe("after expiry");

		// recall returns exactly the requested range from the store
		const recalled = text(results[1]?.model?.[0]);
		expect(recalled).toContain("lines 81–82");
		expect(recalled).toContain("fn80");
		expect(recalled).not.toContain("fn160");

		expect(s.narrow.inspect(root.id).ledger.filesRead.map((r) => r.path)).toContain("src/big.ts");
		await harness.close(ctx);
		s.narrow.close();
	});
});
