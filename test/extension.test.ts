import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import piNarrow from "../index.ts";
import {
	calibrationRatio,
	chooseKeepFrom,
	projectSwapTokens,
	type RawTurn,
	swapErrorPct,
} from "../src/engine/index.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
	delete process.env.PI_CODING_AGENT_DIR;
});

describe("swap projection math (same model, one tokenizer)", () => {
	it("subtracts the dropped slice and adds the summary, scaled by the calibration", () => {
		const projected = projectSwapTokens({
			reportedTokens: 100_000,
			estimatedPrompt: 100_000,
			estimatedDropped: 70_000,
			estimatedTrailing: 500,
			summaryTokens: 3_000,
		});
		expect(projected).toBe(33_500);
	});
	it("scales estimates by how far this model's real count is from ours", () => {
		// provider counted 20% more than our estimate, so the dropped slice is worth 20% more too
		const projected = projectSwapTokens({
			reportedTokens: 120_000,
			estimatedPrompt: 100_000,
			estimatedDropped: 70_000,
			estimatedTrailing: 0,
			summaryTokens: 0,
		});
		expect(projected).toBe(36_000);
	});
	it("adds back a message the swap re-emits, such as pi-durable's anchorUser0", () => {
		const base = { reportedTokens: 100_000, estimatedPrompt: 100_000, estimatedDropped: 70_000, estimatedTrailing: 0, summaryTokens: 3_000 };
		expect(projectSwapTokens({ ...base, estimatedAdded: 6_000 })).toBe(projectSwapTokens(base) + 6_000);
	});
	it("clamps wild calibration and never goes negative", () => {
		expect(calibrationRatio(1_000_000, 10)).toBe(2);
		expect(calibrationRatio(0, 10)).toBe(1);
		expect(projectSwapTokens({ reportedTokens: 10, estimatedPrompt: 10, estimatedDropped: 999, estimatedTrailing: 0, summaryTokens: 0 })).toBe(0);
	});
	it("reports signed prediction error", () => {
		expect(swapErrorPct({ epoch: 1, estimated: 33_000, actual: 30_000 })).toBe(10);
		expect(swapErrorPct({ epoch: 1, estimated: 27_000, actual: 30_000 })).toBe(-10);
		expect(swapErrorPct({ epoch: 1, estimated: 1 })).toBeUndefined();
	});
});

describe("chooseKeepFrom (the tail must cover exactly what the digest does not)", () => {
	const t = (id: string, role: RawTurn["role"]): RawTurn => ({ id, role, text: id, estimatedTokens: 1, safeCutPoint: role === "user" });
	const turns = [t("u1", "user"), t("a1", "assistant"), t("u2", "user"), t("a2", "assistant"), t("u3", "user"), t("a3", "assistant")];

	it("honors a staged tail cut", () => {
		expect(chooseKeepFrom({ stagedFirstKeptId: "u2", turns, midRun: false })).toBe("u2");
	});
	it("keeps from the first turn after the prep, so a reply that landed in the gap survives", () => {
		// digest covers up to u2; a2 (the reply to u2) is in neither the digest nor a user-anchored tail
		expect(chooseKeepFrom({ stagedFirstKeptId: null, preparedThroughId: "u2", turns, midRun: false })).toBe("a2");
		expect(chooseKeepFrom({ stagedFirstKeptId: null, preparedThroughId: "a2", turns, midRun: false })).toBe("u3");
	});
	it("never starts the tail on an orphaned tool result", () => {
		const withTools = [t("u1", "user"), t("a1", "assistant"), t("r1", "toolResult"), t("a2", "assistant")];
		expect(chooseKeepFrom({ stagedFirstKeptId: null, preparedThroughId: "a1", turns: withTools, midRun: false })).toBe("a1");
	});
	it("mid-run also keeps the current exchange's user message", () => {
		expect(chooseKeepFrom({ stagedFirstKeptId: null, preparedThroughId: "u3", turns, midRun: true })).toBe("u3");
		expect(chooseKeepFrom({ stagedFirstKeptId: null, preparedThroughId: "u2", turns, midRun: true })).toBe("a2");
	});
	it("with no prep, keeps the current exchange mid-run and is a clean baton otherwise", () => {
		expect(chooseKeepFrom({ stagedFirstKeptId: null, turns, midRun: true })).toBe("u3");
		expect(chooseKeepFrom({ stagedFirstKeptId: null, turns, midRun: false })).toBeNull();
	});
	it("is a truly clean baton only when nothing is new and the run ended", () => {
		expect(chooseKeepFrom({ stagedFirstKeptId: null, preparedThroughId: "a3", turns, midRun: false })).toBeNull();
	});
});

// ── drive the real extension's handlers with a fake pi ──────────────────────

const WORDS = "x".repeat(12_000); // ~3.4k tokens by pi's chars/3.5 estimate

function setup(config: Record<string, unknown>) {
	const dir = mkdtempSync(join(tmpdir(), "narrow-ext-"));
	dirs.push(dir);
	process.env.PI_CODING_AGENT_DIR = dir;
	writeFileSync(
		join(dir, "narrow.json"),
		JSON.stringify({
			version: 1,
			enabled: true,
			softCeilingTokens: 16_000,
			hardCeilingTokens: 40_000,
			keepRecentTokens: 4_000,
			lastTarget: { provider: "p", id: "m" },
			...config,
		}),
	);

	const handlers = new Map<string, (e: any, c: any) => any>();
	const commands = new Map<string, (args: string, c: any) => Promise<void>>();
	let command: ((args: string, c: any) => Promise<void>) | undefined;
	const usage: Parameters<ExtensionAPI["appendUsage"]>[0][] = [];
	const savedLedgers: { turnCount: number }[] = [];
	let route: ((req: { purpose: string }, context: unknown) => { ephemeralTail?: string }) | undefined;
	const calls: string[] = [];
	const pi: any = {
		on: (name: string, fn: any) => handlers.set(name, fn),
		registerTool: () => {},
		registerCommand: (n: string, o: any) => {
			commands.set(n, o.handler);
			command = o.handler;
		},
		registerVirtualModel: (model: { route: NonNullable<typeof route> }) => {
			route = model.route;
			calls.push("register");
		},
		unregisterVirtualModel: () => {
			route = undefined;
			calls.push("unregister");
		},
		appendEntry: (_type: string, ledger: { turnCount: number }) => {
			savedLedgers.push(ledger);
			calls.push("appendEntry");
		},
		appendUsage: (record: Parameters<ExtensionAPI["appendUsage"]>[0]) => usage.push(record),
		setModel: async (m: unknown) => {
			ctx.model = m;
			return true;
		},
		getActiveTools: () => activeTools,
		setActiveTools: (names: string[]) => {
			calls.push("setActiveTools");
			activeTools = names;
		},
	};
	let activeTools: string[] = ["read", "bash"];
	piNarrow(pi);

	const physical = { provider: "p", id: "m", api: "x", contextWindow: 1_000_000, maxTokens: 8_000, reasoning: false };
	const narrowVm = { provider: "narrow", id: "active", api: "pi-virtual" };
	const notes: string[] = [];
	let usageTokens: number | null = null;
	const ctx: any = {
		cwd: "/tmp",
		model: { provider: "narrow", id: "active", api: "pi-virtual" },
		modelRegistry: {
			find: (p: string, id: string) => (p === "p" && id === "m" ? physical : p === "narrow" && id === "active" ? narrowVm : undefined),
			getAvailable: () => [physical],
			completeSimple: async () => ({
				stopReason: "stop",
				content: [{ type: "text", text: "- user swaps the same model in place" }],
				usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20 },
			}),
		},
		sessionManager: { getBranch: () => [] },
		getContextUsage: () => ({ tokens: usageTokens, contextWindow: 1_000_000, percent: null }),
		ui: { notify: (m: string) => notes.push(m) },
	};

	const user = (id: string, text = WORDS) => ({
		sourceEntry: { type: "message", id, message: { role: "user", content: text } },
		messages: [{ role: "user", content: text }],
	});
	const assistant = (id: string, tokens: number, stopReason = "stop", text = WORDS) => {
		const message = { role: "assistant", stopReason, content: [{ type: "text", text }], usage: { input: tokens, cacheRead: 0, cacheWrite: 0 } };
		return { sourceEntry: { type: "message", id, message }, messages: [message] };
	};
	const turnEnd = (entries: any[], tokens: number, stopReason = "stop") => {
		const last = [...entries].reverse().find((e) => e.sourceEntry.message.role === "assistant")!;
		return handlers.get("turn_end")!(
			{
				message: { ...last.sourceEntry.message, stopReason, usage: { input: tokens, cacheRead: 0, cacheWrite: 0 } },
				messageEntryId: last.sourceEntry.id,
				toolResults: [],
				context: { contextEntries: entries },
			},
			ctx,
		);
	};
	const status = async () => {
		notes.length = 0;
		await command!("status", ctx);
		return notes.join("\n");
	};
	const run = async (args: string) => {
		notes.length = 0;
		await command!(args, ctx);
		return notes.join("\n");
	};
	return {
		user,
		assistant,
		turnEnd,
		status,
		run,
		runWindow: async (args: string) => {
			notes.length = 0;
			await commands.get("window")!(args, ctx);
			return notes.join("\n");
		},
		hasCommand: (name: string) => commands.has(name),
		ctx,
		activeTools: () => activeTools,
		calls,
		fire: (name: string, event: Record<string, unknown> = {}) => handlers.get(name)?.(event, ctx),
		route: (purpose = "continuation") => route!({ purpose }, ctx),
		usage,
		savedLedgers,
		setUsage: (n: number | null) => (usageTokens = n),
	};
}

const settle = () => new Promise((r) => setTimeout(r, 25));

describe("/window command", () => {
	it("registers /window alongside /narrow and opens the inspector when UI is available", async () => {
		const h = setup({});
		expect(h.hasCommand("window")).toBe(true);
		expect(h.hasCommand("narrow")).toBe(true);
		await h.fire("session_start");

		// Headless fallback notifies status text
		expect(await h.runWindow("")).toContain("narrow ON");

		// TUI path mounts WindowInspectorOverlay via ctx.ui.custom
		let mountedTab: string | undefined;
		h.ctx.hasUI = true;
		h.ctx.ui.custom = async (factory: any) => {
			const comp = factory({ requestRender: () => {} }, { fg: (_c: string, t: string) => t, bold: (t: string) => t, inverse: (t: string) => t }, {}, () => {});
			mountedTab = comp.getActiveTab();
		};
		await h.runWindow("refs");
		expect(mountedTab).toBe("refs");
	});
});

describe("extension on/off", () => {
	it("never changes the tool set, so the prompt cache survives on/off", async () => {
		const h = setup({ lastTarget: undefined });
		h.ctx.model = { provider: "p", id: "m", api: "x", contextWindow: 1_000_000, maxTokens: 8_000, reasoning: false };
		await h.fire("session_start");
		const before = [...h.activeTools()];
		await h.run("on");
		expect(h.activeTools()).toEqual(before);
		await h.run("off");
		expect(h.activeTools()).toEqual(before);
		expect(h.calls).not.toContain("setActiveTools");
	});
});

describe("narrow off is no extension", () => {
	it("registers no virtual model and writes nothing when disabled", async () => {
		const h = setup({ enabled: false });
		await h.fire("session_start");
		await h.turnEnd([h.user("u"), h.assistant("a", 41_000)], 41_000);
		await h.fire("session_shutdown");
		expect(h.calls).not.toContain("register");
		expect(h.calls).not.toContain("appendEntry");
		expect(h.calls).not.toContain("setActiveTools");
	});

	it("/narrow off removes the virtual model", async () => {
		const h = setup({});
		await h.fire("session_start");
		expect(h.calls).toContain("register");
		await h.run("off");
		expect(h.calls).toContain("unregister");
		// off then shutdown: a session that never accumulated ledger state writes no entry
		await h.fire("session_shutdown");
		expect(h.calls).not.toContain("appendEntry");
	});

	it("counts only the turns when narrow was selected", async () => {
		const h = setup({});
		await h.fire("session_start");
		const entries = [h.user("u"), h.assistant("a", 1000)];
		await h.turnEnd(entries, 1000);
		await h.run("off");
		await h.turnEnd(entries, 1000);
		await h.fire("session_shutdown");
		expect(h.savedLedgers.map((ledger) => ledger.turnCount)).toEqual([1]);
	});
});

describe("stock staged reads", () => {
	it.each([1, 2])("serves a new read for %i successful requests across retries", async (ttl) => {
		const h = setup({ sliceTtlTurns: ttl });
		await h.fire("session_start");
		const user = h.user("u");
		const toolCall = h.assistant("request-read", 1000, "toolUse");
		await h.fire("message_end", { message: toolCall.sourceEntry.message });
		const spilled = await h.fire("tool_result", {
			toolName: "read", input: { path: "sample.txt" }, content: [{ type: "text", text: WORDS }], isError: false,
		});
		expect(spilled.details.narrow.ref).toBeTruthy();
		await h.fire("message_end", { message: { role: "toolResult" } });
		await h.turnEnd([user, toolCall], 1000, "toolUse");

		for (const stopReason of ["error", "aborted"]) {
			const failed = h.assistant(stopReason, 0, stopReason);
			await h.fire("message_end", { message: failed.sourceEntry.message });
			await h.turnEnd([user, failed], 0, stopReason);
			expect(h.route("retry").ephemeralTail).toContain(WORDS);
		}
		for (let i = 0; i < ttl; i++) {
			expect(h.route().ephemeralTail).toContain(WORDS);
			const reply = h.assistant(`reply-${i}`, 1000);
			await h.fire("message_end", { message: reply.sourceEntry.message });
			await h.turnEnd([user, reply], 1000);
		}
		expect(h.route().ephemeralTail).toBeUndefined();
		await h.fire("session_shutdown");
	});
});

describe("extension turn_end swap", () => {
	it("prepares a baton at the soft ceiling, swaps at the next boundary, then measures the real result", async () => {
		const h = setup({ keepTail: true });
		const entries = [h.user("u1"), h.assistant("a1", 17_000), h.user("u2"), h.assistant("a2", 17_000), h.user("u3"), h.assistant("a3", 17_000)];

		// soft ceiling crossed: helper starts, nothing swaps yet
		expect(await h.turnEnd(entries, 17_000)).toBeUndefined();
		await settle();
		expect(h.usage).toEqual([{
			kind: "baton",
			provider: "p",
			model: "m",
			usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20 },
			note: expect.stringMatching(/^prose digest \d+ms$/),
		}]);

		// next boundary: the staged baton lands as a compaction entry that keeps a tail
		const swap = await h.turnEnd([...entries, h.user("u4"), h.assistant("a4", 18_000)], 18_000);
		const draft = swap?.entries?.[0];
		expect(draft.type).toBe("compaction");
		expect(draft.firstKeptEntryId).not.toBeNull();
		expect(draft.summary).toContain("Conversational Prose Digest");
		expect(draft.summary).toContain("swaps the same model in place");

		// pi reports unknown usage right after compaction; we show our projection instead of "?"
		h.setUsage(null);
		const pending = await h.status();
		expect(pending).toMatch(/now ~\d+(\.\d)?k \(projected\)/);
		expect(pending).toContain("awaiting first response");

		// first real response after the swap reveals the true context use
		const post = [h.user("u5"), h.assistant("a5", 9_000)];
		expect(await h.turnEnd(post, 9_000)).toBeUndefined();
		const measured = await h.status();
		expect(measured).toContain("actual 9k");
		expect(measured).toMatch(/predicted \d+(\.\d)?k → actual 9k \([+-]?\d+% error\)/);
	});

	it("keeps undigested turns in clean-baton mode instead of dropping everything", async () => {
		const h = setup({ keepTail: false });
		const prepped = [h.user("u1"), h.assistant("a1", 17_000), h.user("u2"), h.assistant("a2", 17_000)];
		expect(await h.turnEnd(prepped, 17_000)).toBeUndefined();
		await settle();

		// two more exchanges landed while the helper ran; neither is in the digest
		const grown = [...prepped, h.user("u3"), h.assistant("a3", 18_000), h.user("u4"), h.assistant("a4", 18_500)];
		const swap = await h.turnEnd(grown, 18_500);
		expect(swap.entries[0].firstKeptEntryId).toBe("u3");
	});

	it("burst fallback swaps with zero LLM calls and still keeps the in-flight exchange", async () => {
		const h = setup({ keepTail: false });
		const entries = [h.user("old"), h.assistant("old-reply", 30_000), h.user("u1"), h.assistant("a1", 41_000, "toolUse")];
		const swap = await h.turnEnd(entries, 41_000, "toolUse");
		expect(swap.entries[0].type).toBe("compaction");
		expect(swap.entries[0].firstKeptEntryId).toBe("u1");
		expect(swap.entries[0].summary).toContain("burst-fallback");
		expect(h.usage).toHaveLength(0);
	});

	it.each(["toolUse", "stop"])("keeps the cache when a %s turn can only drop system metadata", async (stopReason) => {
		const h = setup({ keepTail: true });
		const systemMessage = { role: "system", content: "System instructions" };
		const entries = [
			{ sourceEntry: { type: "message", id: "system", message: systemMessage }, messages: [systemMessage] },
			h.user("u"), h.assistant("a", 17_000, stopReason),
		];
		expect(await h.turnEnd(entries, 17_000, stopReason)).toBeUndefined();
		await settle();
		expect(h.usage).toHaveLength(0);
		expect(await h.turnEnd(entries, 41_000, stopReason)).toBeUndefined();
		expect(await h.turnEnd(entries, 42_000, stopReason)).toBeUndefined();
		expect(h.savedLedgers).toHaveLength(0);
	});

	it.each([17_000, 41_000])("at %i tokens keeps a prefix smaller than its replacement summary", async (tokens) => {
		const h = setup({});
		const entries = [
			h.user("old", "hi"), h.assistant("old-reply", 100, "stop", "two words"),
			h.user("kept", WORDS.repeat(2)), h.assistant("reply", tokens, "stop", "ok"),
		];
		expect(await h.turnEnd(entries, tokens)).toBeUndefined();
		await settle();
		const follow = [...entries, h.user("next", "go on"), h.assistant("next-reply", tokens, "stop", "ok")];
		expect(await h.turnEnd(follow, tokens)).toBeUndefined();
		expect(h.savedLedgers).toHaveLength(0);
		if (tokens === 17_000) {
			// A later exchange now ages out the large turn. A rejected tiny cut must not pin the old plan.
			const grown = [...follow, h.user("latest", WORDS.repeat(2)), h.assistant("latest-reply", tokens, "stop", "ok")];
			expect(await h.turnEnd(grown, tokens)).toBeUndefined();
			await settle();
			const draft = await h.turnEnd([...grown, h.user("again", "ok"), h.assistant("done", tokens, "stop", "ok")], tokens);
			expect(draft?.entries[0].firstKeptEntryId).toBe("latest");
		}
	});

	it("counts the new assistant reply when comparing a swap with the next unmodified request", async () => {
		const h = setup({ keepTail: false });
		const swap = await h.turnEnd([h.user("u", "hi"), h.assistant("reply", 41_000)], 41_000);
		expect(swap?.entries[0].type).toBe("compaction");
		expect(swap?.entries[0].firstKeptEntryId).toBeNull();
	});

	it("does nothing below the soft ceiling", async () => {
		const h = setup({});
		expect(await h.turnEnd([h.user("u1"), h.assistant("a1", 5_000)], 5_000)).toBeUndefined();
		await settle();
		expect(h.usage).toHaveLength(0);
	});
});
