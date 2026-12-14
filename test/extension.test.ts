import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { convertToLlm, type ExtensionAPI, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fauxAssistantMessage, fauxToolCall, type Message, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import piNarrow from "../index.ts";
import {
	calibrationRatio,
	projectSwapTokens,
	swapErrorPct,
} from "../src/engine/index.ts";

const dirs: string[] = [];
afterEach(() => {
	vi.useRealTimers();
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
			keepRecentTokens: 6_005,
			lastTarget: { provider: "p", id: "m" },
			...config,
		}),
	);

	const handlers = new Map<string, (e: any, c: any) => any>();
	const commands = new Map<string, (args: string, c: any) => Promise<void>>();
	let command: ((args: string, c: any) => Promise<void>) | undefined;
	const usage: Parameters<ExtensionAPI["appendUsage"]>[0][] = [];
	const events: { type: string; customType: string; data: unknown; timestamp: string }[] = [];
	const statuses: (string | undefined)[] = [];
	const renderers = new Map<string, (entry: unknown, opts: unknown, theme: unknown) => any>();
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
		registerEntryRenderer: (name: string, renderer: any) => renderers.set(name, renderer),
		appendEntry: (customType: string, ledger: { turnCount: number }) => {
			if (customType === "pi-narrow.ledger") savedLedgers.push(ledger);
			else events.push({ type: "custom", customType, data: ledger, timestamp: new Date().toISOString() });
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
		sessionManager: { getBranch: () => [], getSessionId: () => "test-session" },
		getContextUsage: () => ({ tokens: usageTokens, contextWindow: 1_000_000, percent: null }),
		ui: {
			notify: (m: string) => notes.push(m),
			setStatus: (key: string, value: string | undefined) => {
				expect(key).toBe("pi-narrow");
				statuses.push(value);
			},
			theme: { fg: (_color: string, s: string) => s },
		},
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
		const last = [...entries].reverse().find((e) => e.sourceEntry.message?.role === "assistant")!;
		return handlers.get("turn_end")!(
			{
				message: { ...last.sourceEntry.message, stopReason, usage: { input: tokens, cacheRead: 0, cacheWrite: 0 } },
				messageEntryId: last.sourceEntry.id,
				toolResults: [],
				context: { contextEntries: entries, llmMessages: convertToLlm(entries.flatMap((e) => e.messages)) },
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
		dir,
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
		savedLedgers, events, statuses, notes,
		notices: () => events.map(e => renderers.get(e.customType)?.(e, {}, ctx.ui.theme)?.render(160).join("\n")).join("\n"),
		setUsage: (n: number | null) => (usageTokens = n),
	};
}

const settle = () => new Promise<void>(resolve => setImmediate(resolve));

describe("Narrow activity", () => {
	function watching() {
		const h = setup({ keepTail: false });
		h.ctx.hasUI = true;
		h.setUsage(15_000);
		h.fire("session_start");
		const entries = [h.user("u"), h.assistant("a", 17_000)];
		return { ...h, entries };
	}

	it("animates only in flight, distinguishes ready from adopted, then reports measured savings", async () => {
		vi.useFakeTimers();
		const h = watching();
		expect(h.statuses.at(-1)).toContain("15k/16k/40k");
		const response = Promise.withResolvers<unknown>();
		h.ctx.modelRegistry.completeSimple = () => response.promise;
		h.turnEnd(h.entries, 17_000);
		expect(h.notices()).toMatch(/synthesis started/i);
		const initial = h.statuses.at(-1);
		vi.advanceTimersByTime(120);
		expect(initial).toContain("⠋");
		expect(h.statuses.at(-1)).toContain("⠙");
		vi.advanceTimersByTime(960);
		expect(h.statuses.at(-1)).not.toEqual(initial);
		expect(h.statuses.at(-1)).toMatch(/Narrow.*1s/);
		expect(h.events).toHaveLength(1);
		response.resolve({ stopReason: "stop", content: [{ type: "text", text: "Saved state" }],
			usage: { input: 100, cacheRead: 900, cacheWrite: 0, output: 42, cost: { total: 0.03 } } });
		await vi.advanceTimersByTimeAsync(0);
		expect(h.statuses.at(-1)).toMatch(/ready/i);
		expect(vi.getTimerCount()).toBe(0);
		expect(h.notices()).toMatch(/ready.*1\.1s.*42.*90%/is);
		expect(h.notices()).not.toMatch(/replaced/i);
		const swap = h.turnEnd([...h.entries, h.user("late"), h.assistant("later", 18_000)], 18_000);
		expect(swap.entries[1]).toMatchObject({ type: "custom", customType: "pi-narrow.activity" });
		h.events.push({ ...swap.entries[1], timestamp: new Date().toISOString() });
		expect(h.notices()).toMatch(/window replaced.*18k.*~.*1 exchange/is);
		h.turnEnd([h.user("u2"), h.assistant("a2", 9_000)], 9_000);
		expect(h.notices()).toMatch(/measured.*9k.*50%/is);
		expect(h.statuses.at(-1)).toContain("9k/16k/40k");
		h.ctx.sessionManager.getBranch = () => [...h.events, ...h.usage.map(r => ({...r, type: "usage"}))];
		const reloaded = setup({});
		reloaded.ctx.sessionManager = h.ctx.sessionManager;
		await reloaded.fire("session_start");
		expect(await reloaded.runWindow("activity")).toMatch(/\$0\.03.*measured/is);
		expect(await reloaded.runWindow("synthesis")).toContain("Saved state");
		expect(await reloaded.status()).toMatch(/predicted .* reclaimed.*actual 50% reclaimed/);
	});

	it("refreshes an open inspector when background synthesis finishes", async () => {
		const h = watching();
		const response = Promise.withResolvers<unknown>();
		h.ctx.modelRegistry.completeSimple = () => response.promise;
		h.ctx.sessionManager.getBranch = () => h.events;
		h.turnEnd(h.entries, 17_000);
		const done = Promise.withResolvers<void>();
		let panel: any;
		h.ctx.ui.custom = (factory: any) => {
			panel = factory({ requestRender: () => {} }, { ...h.ctx.ui.theme, bold: (s: string) => s }, {}, done.resolve);
			return done.promise;
		};
		const command = h.runWindow("activity");
		expect(panel.render(80).join("\n")).toContain("Background synthesis started");
		response.resolve(fauxAssistantMessage("The last document."));
		await settle();
		expect(panel.render(80).join("\n")).toContain("Synthesis ready");
		panel.handleInput("\x1b");
		await command;
	});

	it("delegates to Pi compaction at the hard ceiling and ignores the aborted fork's late result", async () => {
		const h = watching();
		const response = Promise.withResolvers<unknown>();
		h.ctx.modelRegistry.completeSimple = () => response.promise;
		h.turnEnd(h.entries, 17_000);
		const decision = h.turnEnd([...h.entries, h.user("late"), h.assistant("later", 41_000)], 41_000);
		expect(decision).toEqual({ compact: true });
		expect(h.notices()).toMatch(/hard ceiling.*pi compaction/i);
		response.resolve({ stopReason: "stop", content: [{ type: "text", text: "stale" }] });
		await settle();
		expect(h.notices()).not.toMatch(/ready|stale/);
	});

	it("shows failures, discards and model changes; stops repainting on shutdown", async () => {
		vi.useFakeTimers();
		const h = watching();
		h.ctx.modelRegistry.completeSimple = async () => { throw new Error("offline"); };
		h.turnEnd(h.entries, 17_000);
		await vi.advanceTimersByTimeAsync(0);
		expect(h.notices()).toMatch(/failed.*offline/i);
		expect(vi.getTimerCount()).toBe(0);
		h.ctx.modelRegistry.completeSimple = () => new Promise(() => {});
		h.turnEnd(h.entries, 17_000);
		await h.fire("model_select", { previousModel: h.ctx.model, model: { provider: "p", id: "m" } });
		expect(h.notices()).toMatch(/discarded.*model/i);
		expect(h.notices()).toMatch(/inactive.*p\/m/i);
		expect(h.statuses.at(-1)).toMatch(/paused/i);
		expect(vi.getTimerCount()).toBe(0);
		await h.fire("model_select", { model: h.ctx.model });
		h.turnEnd(h.entries, 17_000);
		expect(vi.getTimerCount()).toBe(1);
		await h.fire("session_shutdown", { reason: "reload" });
		expect(h.statuses.at(-1)).toBeUndefined();
		expect(vi.getTimerCount()).toBe(0);
	});

	it("records a rejected completed document before delegating hard-ceiling compaction and keeps it inspectable", async () => {
		const h = watching();
		h.ctx.modelRegistry.completeSimple = async () => fauxAssistantMessage("Too long\n" + WORDS.repeat(8));
		h.turnEnd(h.entries, 17_000);
		await settle();
		const decision = h.turnEnd([...h.entries, h.user("late"), h.assistant("later", 41_000)], 41_000);
		expect(decision).toEqual({ compact: true });
		h.ctx.sessionManager.getBranch = () => h.events;
		expect(h.notices()).toMatch(/ready.*discarded.*not save space.*pi compaction/is);
		expect(h.notices()).not.toContain("Too long");
		expect(await h.runWindow("synthesis")).toContain("Too long\n");
		expect(await h.runWindow("activity")).toMatch(/pi compaction.*discarded.*ready/is);
	});

	it("keeps running when a footer or activity write fails", async () => {
		vi.useFakeTimers();
		const h = watching();
		h.ctx.ui.setStatus = () => { throw new Error("UI closed"); };
		h.events.push = () => { throw new Error("activity unavailable"); };
		h.turnEnd(h.entries, 17_000);
		await vi.advanceTimersByTimeAsync(300);
		expect(h.usage).toHaveLength(1);
		expect(vi.getTimerCount()).toBe(0);
		const swap = h.turnEnd([...h.entries, h.user("u"), h.assistant("a", 19_000)], 19_000);
		expect(swap.entries[0].summary).toContain("swaps the same model");
	});

	it("reports a hold once and clears an active ticker when switched off", async () => {
		vi.useFakeTimers();
		const h = setup({ keepTail: true });
		h.ctx.hasUI = true;
		h.fire("session_start");
		const short = [h.user("u"), h.assistant("a", 17_000)];
		h.turnEnd(short, 17_000, "toolUse");
		h.turnEnd(short, 17_000, "toolUse");
		expect(h.notices()).toMatch(/unchanged.*no replaceable history/i);
		expect(h.events).toHaveLength(1);
		expect(h.statuses.at(-1)).toContain("held");
		h.ctx.modelRegistry.completeSimple = () => new Promise(() => {});
		h.turnEnd([...short, h.user("u2"), h.assistant("a2", 18_000)], 18_000);
		expect(vi.getTimerCount()).toBe(1);
		await h.run("off");
		expect(h.statuses.at(-1)).toBeUndefined();
		expect(vi.getTimerCount()).toBe(0);
		expect(h.notices()).toMatch(/discarded.*off/i);
	});

	it("restores an earlier Narrow handoff, not a fallback or unrelated compaction", async () => {
		const h = setup({});
		h.ctx.sessionManager.getBranch = () => [
			{ type: "message", message: { role: "user", content: "Session start" } },
			{ type: "compaction", details: { narrow: true }, summary: "Last adopted handoff" },
			{ type: "compaction", details: { narrow: true }, summary: "Last adopted handoff\n<!-- pi-narrow burst-fallback -->\nOther" },
			{ type: "compaction", summary: "Manual summary" },
		];
		h.ctx.hasUI = true;
		h.ctx.model = { provider: "p", id: "m" };
		await h.fire("session_start");
		expect(h.statuses.at(-1)).toContain("paused");
		expect(h.notes.join("\n")).toMatch(/Narrow inactive.*window on/i);
		expect(await h.runWindow("synthesis")).toBe("Last adopted handoff");
	});

	it("keeps headless sessions free of tickers", async () => {
		const h = setup({});
		h.fire("session_start");
		h.turnEnd([h.user("u"), h.assistant("a", 17_000)], 17_000);
		await settle();
		expect(h.statuses).toEqual([]);
	});
});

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
		await h.runWindow("activity");
		expect(mountedTab).toBe("activity");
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
	it("forks the projected tool boundary and preserves a later correction and tool exchange outside the overlap", async () => {
		const h = setup({ keepRecentTokens: 128 });
		const session = SessionManager.inMemory();
		h.ctx.sessionManager = session;
		const end = (reason = "stop") => h.turnEnd(session.buildSessionProjection().entries, 18_000, reason);
		const pending = Promise.withResolvers<ReturnType<typeof fauxAssistantMessage>>();
		const forks: { model: unknown; messages: Message[]; options: SimpleStreamOptions }[] = [];
		h.ctx.modelRegistry.completeSimple = (model: unknown, context: { messages: Message[] }, options: SimpleStreamOptions) => {
			forks.push({ model, messages: context.messages, options });
			return pending.promise;
		};
		session.appendMessage({ role: "system", content: "Stable instructions", timestamp: 1, toolsAdded: [
			{ name: "read", description: "Read", parameters: { type: "object", properties: {} } as never },
		] });
		session.appendMessage({ role: "user", content: WORDS + "original intent", timestamp: 2 });
		session.appendMessage(fauxAssistantMessage(WORDS));
		session.appendMessage({ role: "user", content: "Measure first", timestamp: 2 });
		session.appendMessage(fauxAssistantMessage(WORDS.repeat(2)));
		const kept = session.appendMessage({ role: "user", content: "Check the evidence", timestamp: 3 });
		const tool = (id: string, evidence: string) => {
			const call = { ...fauxToolCall("read", { path: id }), id };
			session.appendMessage(fauxAssistantMessage([
				{ type: "thinking", thinking: "valid before adoption", thinkingSignature: "s".repeat(1000) }, call,
			], { stopReason: "toolUse" }));
			session.appendMessage({ role: "toolResult", toolCallId: id, toolName: "read",
				content: [{ type: "text", text: evidence }], isError: false, timestamp: 4 });
		};
		tool("first", "verified: ref:123456789abc");
		const snapshot = convertToLlm(session.buildSessionProjection().messages);
		expect(await end("toolUse")).toBeUndefined();
		session.appendMessage({ role: "user", content: "Correction: do not publish " + WORDS, timestamp: 5 });
		tool("second", "later evidence");
		expect(await end("toolUse")).toBeUndefined();
		expect(forks).toHaveLength(1);
		const fork = forks[0]!;
		expect(fork.messages.map(m => m.role)).toEqual([...snapshot.map(m => m.role), "user"]);
		expect(fork.messages.slice(0, -1)).toEqual(snapshot);
		expect(fork.model).toMatchObject({ provider: "p", id: "m" });
		expect(fork.options).toMatchObject({ disableContinuation: true, transport: "sse", sessionId: session.getSessionId() });
		pending.resolve(fauxAssistantMessage("Conclusions from evidence"));
		await new Promise<void>(resolve => setImmediate(resolve));
		session.appendMessage(fauxAssistantMessage("acknowledged"));
		const draft = (await end()).entries[0];
		expect(draft.firstKeptEntryId).toBe(kept);
		session.appendCompaction(draft.summary, draft.firstKeptEntryId, 18_000);
		const next = convertToLlm(session.buildSessionProjection().messages);
		expect(next.map(m => m.role)).toEqual(["system", "user", "user", "assistant", "toolResult", "user", "assistant", "toolResult", "assistant"]);
		expect(JSON.stringify(next[1])).toContain("Conclusions from evidence");
		expect(next[2]).toEqual(snapshot[5]);
		expect(next[4]).toEqual(snapshot[7]);
		expect(next[5]?.content).toBe("Correction: do not publish " + WORDS);
		expect(next[7]).toMatchObject({ toolCallId: "second", content: [{ text: "later evidence" }] });
		expect(JSON.stringify(next)).not.toContain("valid before adoption");
		expect(JSON.stringify(session.getBranch())).toContain("valid before adoption");
	});

	it("reloads the prompt and replaces the previous document rather than stacking it", async () => {
		const h = setup({ keepTail: false, synthesisMaxTokens: 2048, batonModel: "other/model" });
		const session = SessionManager.inMemory();
		h.ctx.sessionManager = session;
		h.ctx.routedModel = { thinkingLevel: "high" };
		const forks: Message[][] = [];
		const settings: SimpleStreamOptions[] = [];
		h.ctx.modelRegistry.completeSimple = async (_model: unknown, context: { messages: Message[] }, opts: SimpleStreamOptions) => {
			forks.push(context.messages);
			settings.push(opts);
			return fauxAssistantMessage("Document " + forks.length);
		};
		const turn = async (user: string) => {
			session.appendMessage({ role: "user", content: user + WORDS, timestamp: Date.now() });
			session.appendMessage(fauxAssistantMessage(WORDS));
			return h.turnEnd(session.buildSessionProjection().entries, 18_000);
		};
		const cycle = async () => {
			expect(await turn("prepare")).toBeUndefined();
			await settle();
			const draft = (await turn("after")).entries[0];
			session.appendCompaction(draft.summary, draft.firstKeptEntryId, 18_000);
		};
		await cycle();
		const path = join(h.dir, "narrow", "synthesis.md");
		const original = readFileSync(path, "utf8");
		expect(original).toContain("Write the handoff");
		expect(forks[0]!.at(-1)?.content).toBe(original);
		expect(settings[0]).toMatchObject({ reasoning: "low", maxTokens: 2048 });
		writeFileSync(path, "Keep only unresolved questions.");
		await cycle();
		expect(forks[1]!.at(-1)?.content).toBe("Keep only unresolved questions.");
		expect(JSON.stringify(forks[1])).toContain("Document 1");
		const active = JSON.stringify(session.buildSessionProjection().messages);
		expect(active).toContain("Document 2");
		expect(active).not.toContain("Document 1");
		expect(readFileSync(path, "utf8")).toBe("Keep only unresolved questions.");
		writeFileSync(path, "  \n");
		await cycle();
		expect(forks[2]!.at(-1)?.content).toBe(original);
		expect(readFileSync(path, "utf8")).toBe("  \n");
	});

	it.each(["context edit", "compaction", "branch"])("rejects a ready document after a %s even with overlap off", async change => {
		const h = setup({ keepTail: false });
		const session = SessionManager.inMemory();
		h.ctx.sessionManager = session;
		const first = session.appendMessage({ role: "user", content: WORDS, timestamp: 1 });
		session.appendMessage(fauxAssistantMessage(WORDS));
		await h.turnEnd(session.buildSessionProjection().entries, 18_000);
		await settle();
		expect(h.usage).toHaveLength(1);
		if (change === "context edit") session.appendContextEdit(first, { content: "corrected " + WORDS });
		if (change === "compaction") session.appendCompaction("different history", first, 18_000);
		if (change === "branch") await h.fire("session_tree");
		session.appendMessage({ role: "user", content: "new", timestamp: 3 });
		session.appendMessage(fauxAssistantMessage("new reply"));
		expect(await h.turnEnd(session.buildSessionProjection().entries, 19_000)).toBeUndefined();
		expect(h.notices()).toMatch(change === "branch" ? /discarded.*branch changed/i : /discarded.*snapshot changed/i);
		expect(h.savedLedgers).toHaveLength(0);
	});

	it("aborts a slow fork at the hard limit, delegates to Pi compaction, and ignores a late completion", async () => {
		const h = setup({ keepTail: false });
		const pending = Promise.withResolvers<ReturnType<typeof fauxAssistantMessage>>();
		const signals: AbortSignal[] = [];
		h.ctx.modelRegistry.completeSimple = (_m: unknown, _c: unknown, opts: SimpleStreamOptions) => {
			signals.push(opts.signal!);
			return pending.promise;
		};
		const initial = [h.user("old"), h.assistant("old-answer", 18_000)];
		await h.turnEnd(initial, 18_000);
		const correction = [...initial, h.user("correction"), h.assistant("ack", 20_000)];
		expect(await h.turnEnd(correction, 20_000)).toBeUndefined();
		const grown = [...correction, h.user("now"), h.assistant("live", 41_000, "toolUse")];
		const decision = await h.turnEnd(grown, 41_000, "toolUse");
		expect(decision).toEqual({ compact: true });
		expect(signals).toHaveLength(1);
		expect(signals[0]!.aborted).toBe(true);
		pending.resolve(fauxAssistantMessage("obsolete result"));
		await settle();
		expect(h.usage).toHaveLength(0);
	});

	it.each(["length", "toolUse", "empty", "error", "aborted"] as const)("discards a %s response without adopting partial text", async kind => {
		const h = setup({ keepTail: false });
		h.ctx.modelRegistry.completeSimple = async () => kind === "empty" ? fauxAssistantMessage("  ")
			: kind === "toolUse" ? fauxAssistantMessage([{ type: "text", text: "partial" }, fauxToolCall("write", {})])
			: fauxAssistantMessage("partial", { stopReason: kind });
		const entries = [h.user("old"), h.assistant("old-answer", 18_000)];
		await h.turnEnd(entries, 18_000);
		await settle();
		const next = [...entries, h.user("now"), h.assistant("new", 41_000)];
		expect(await h.turnEnd(next, 41_000)).toEqual({ compact: true });
	});

	it("prepares a synthesis at the soft ceiling, swaps at the next boundary, then measures the real result", async () => {
		const h = setup({ keepTail: true });
		const entries = [h.user("u1"), h.assistant("a1", 17_000), h.user("u2"), h.assistant("a2", 17_000), h.user("u3"), h.assistant("a3", 17_000)];

		// The fork starts at the soft ceiling; the foreground does not wait.
		expect(await h.turnEnd(entries, 17_000)).toBeUndefined();
		await settle();
		expect(h.usage).toEqual([{
			kind: "baton",
			provider: "p",
			model: "m",
			usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20 },
			note: expect.stringMatching(/^synthesis \d+ms$/),
		}]);

		// At the next boundary Pi can adopt the document with its overlap.
		const swap = await h.turnEnd([...entries, h.user("u4"), h.assistant("a4", 18_000)], 18_000);
		const draft = swap?.entries?.[0];
		expect(draft.type).toBe("compaction");
		expect(draft.firstKeptEntryId).toBe("u3");
		expect(draft.summary).not.toContain("Mechanical Ledger");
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

	it("keeps post-snapshot turns when optional overlap is off", async () => {
		const h = setup({ keepTail: false });
		const prepped = [h.user("u1"), h.assistant("a1", 17_000), h.user("u2"), h.assistant("a2", 17_000)];
		expect(await h.turnEnd(prepped, 17_000)).toBeUndefined();
		await settle();

		// Neither of these exchanges was part of the fork.
		const grown = [...prepped, h.user("u3"), h.assistant("a3", 18_000), h.user("u4"), h.assistant("a4", 18_500)];
		const swap = await h.turnEnd(grown, 18_500);
		expect(swap.entries[0].firstKeptEntryId).toBe("u3");
	});

	it("a hard-limit burst delegates to Pi compaction without launching a Narrow fork", async () => {
		const h = setup({ keepTail: false });
		const entries = [h.user("old"), h.assistant("old-reply", 30_000), h.user("u1"), h.assistant("a1", 41_000, "toolUse")];
		const decision = await h.turnEnd(entries, 41_000, "toolUse");
		expect(decision).toEqual({ compact: true });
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
			// The short "next" exchange and "latest" both fit within 24,020 bytes.
			expect(draft?.entries[0].firstKeptEntryId).toBe("next");
		}
	});

	it("counts the new assistant reply when comparing a swap with the next unmodified request", async () => {
		const h = setup({ keepTail: false });
		const entries = [h.user("u", "hi"), h.assistant("reply", 17_000)];
		expect(await h.turnEnd(entries, 17_000)).toBeUndefined();
		await settle();
		const swap = await h.turnEnd(entries, 17_000);
		expect(swap?.entries[0].type).toBe("compaction");
		expect(swap?.entries[0].firstKeptEntryId).toBeNull();
	});

	it("declines a fork that cannot fit its output and rejects an oversized retained tail", async () => {
		const h = setup({ keepTail: true, keepRecentTokens: 50_000 });
		h.ctx.modelRegistry.find("p", "m").contextWindow = 24_000;
		const entries = [h.user("user", WORDS.repeat(5)), h.assistant("answer", 18_000)];
		expect(await h.turnEnd(entries, 18_000)).toBeUndefined();
		await settle();
		expect(h.usage).toHaveLength(0);
		const huge = [...entries, h.user("latest"), h.assistant("active", 21_000, "toolUse", WORDS.repeat(12))];
		expect(await h.turnEnd(huge, 21_000, "toolUse")).toBeUndefined();
		expect(h.savedLedgers).toHaveLength(0);

		await h.run("tail off");
		expect(await h.turnEnd(huge, 21_000, "toolUse")).toBeUndefined();
	});

	it("does nothing below the soft ceiling", async () => {
		const h = setup({});
		expect(await h.turnEnd([h.user("u1"), h.assistant("a1", 5_000)], 5_000)).toBeUndefined();
		await settle();
		expect(h.usage).toHaveLength(0);
	});

	it("swaps repeatedly across completed tool batches with a single user prompt, yields batches when ready, and adopts while idle", async () => {
		const h = setup({ keepRecentTokens: 225 });
		const session = SessionManager.inMemory();
		h.ctx.sessionManager = session;
		h.ctx.isIdle = () => false;
		const forks: SimpleStreamOptions[] = [];
		let pending = Promise.withResolvers<ReturnType<typeof fauxAssistantMessage>>();
		h.ctx.modelRegistry.completeSimple = (_m: unknown, _c: unknown, opts: SimpleStreamOptions) => {
			forks.push(opts);
			return pending.promise;
		};
		h.ctx.routedModel = { thinkingLevel: "high" };
		await h.fire("session_start");

		session.appendMessage({ role: "system", content: "Instructions", timestamp: 1 });
		session.appendMessage({ role: "user", content: "Autonomous multi-batch run " + WORDS, timestamp: 2 });

		const appendBatch = (n: number, payload = "ok") => {
			const id = `b_${n}`;
			const call = { ...fauxToolCall("bash", { command: `echo ${n}` }), id };
			session.appendMessage(fauxAssistantMessage([call], { stopReason: "toolUse" }));
			session.appendMessage({ role: "toolResult", toolCallId: id, toolName: "bash",
				content: [{ type: "text", text: payload }], isError: false, timestamp: 10 + n });
		};

		appendBatch(1, WORDS);
		appendBatch(2, "step2-done");
		// Crosses soft ceiling inside a single user exchange: launches low-effort synthesis at completed batch boundary!
		expect(await h.turnEnd(session.buildSessionProjection().entries, 18_000, "toolUse")).toBeUndefined();
		expect(forks).toHaveLength(1);
		expect(forks[0]?.reasoning).toBe("low");

		// While synthesis finishes during the next batch, completed step 1 runs, then step 2 yields cleanly!
		await h.fire("turn_start", { turnIndex: 3, timestamp: 30 });
		expect(await h.fire("tool_call", { toolName: "bash", toolCallId: "b_3/1", parentToolCallId: "b_3", input: { command: "echo 3a" } })).toBeUndefined();
		await h.fire("tool_result", { toolName: "bash", toolCallId: "b_3/1", parentToolCallId: "b_3", input: { command: "echo 3a" }, content: [{ type: "text", text: "3a" }], isError: false });
		pending.resolve(fauxAssistantMessage("Epoch 1 cliff notes"));
		await settle();

		const yieldDecision = await h.fire("tool_call", { toolName: "bash", toolCallId: "b_3/2", parentToolCallId: "b_3", input: { command: "echo 3b" } });
		expect(yieldDecision).toMatchObject({ block: true, yield: true, reason: expect.stringContaining("bash") });

		appendBatch(3, "late-arrival-preserved");
		const swap1 = await h.turnEnd(session.buildSessionProjection().entries, 19_000, "toolUse");
		expect(swap1?.entries[0]).toMatchObject({ type: "compaction", summary: expect.stringContaining("Epoch 1 cliff notes") });
		session.appendCompaction(swap1.entries[0].summary, swap1.entries[0].firstKeptEntryId, 19_000, swap1.entries[0].details);
		const afterSwap1 = JSON.stringify(session.buildSessionProjection().messages);
		expect(afterSwap1).toContain("Epoch 1 cliff notes");
		expect(afterSwap1).toContain("late-arrival-preserved");

		// Second swap with STILL no new user prompt, adopting while idle after the run settles!
		pending = Promise.withResolvers<ReturnType<typeof fauxAssistantMessage>>();
		appendBatch(4, WORDS);
		appendBatch(5, "final-batch");
		expect(await h.turnEnd(session.buildSessionProjection().entries, 18_500, "stop")).toBeUndefined();
		expect(forks).toHaveLength(2);

		const idleCommits: any[] = [];
		h.ctx.isIdle = () => true;
		h.ctx.commitIdleBoundary = (drafts: any[]) => {
			idleCommits.push(...drafts);
			for (const d of drafts) {
				if (d.type === "compaction") session.appendCompaction(d.summary, d.firstKeptEntryId, 18_500, d.details);
			}
			return true;
		};
		pending.resolve(fauxAssistantMessage("Epoch 2 idle cliff notes"));
		await settle();
		expect(idleCommits[0]).toMatchObject({ type: "compaction", summary: expect.stringContaining("Epoch 2 idle cliff notes") });
		expect(JSON.stringify(session.buildSessionProjection().messages)).toContain("Epoch 2 idle cliff notes");
	});

	it("falls back to native thinking when the model emits no checkpoint tag", async () => {
		const h = setup({ checkpoints: true });
		await h.fire("session_start");
		const msg = fauxAssistantMessage([
			{ type: "thinking", thinking: "**Checking tokens**\n\nRuled out cache drift; the tail expired.", thinkingSignature: '{"id":"rs_1"}' },
			{ type: "text", text: "answer" },
		]);
		const end = await h.fire("message_end", { message: msg });
		expect(end).toBeUndefined(); // native thinking left untouched
		const note = h.events.find(e => e.customType === "pi-narrow.checkpoint");
		expect((note?.data as { summary?: string })?.summary).toContain("Ruled out cache drift");
	});

	it("delegates to normal Pi compaction at the hard cap when no usable synthesis is ready", async () => {
		const h = setup({ keepTail: false });
		await h.fire("session_start");
		const decision = await h.turnEnd([h.user("u", WORDS), h.assistant("a", 41_000)], 41_000);
		expect(decision).toEqual({ compact: true });
	});

	it("captures active-branch reasoning checkpoints off-wire and restores retained ones on swap", async () => {
		const h = setup({ checkpoints: true, keepRecentTokens: 100 });
		const session = SessionManager.inMemory();
		h.ctx.sessionManager = session;
		const forkInputs: Message[][] = [];
		h.ctx.modelRegistry.completeSimple = async (_m: unknown, c: { messages: Message[] }) => {
			forkInputs.push(c.messages);
			return fauxAssistantMessage("Checkpoint-aware synthesis");
		};
		await h.fire("session_start");
		expect(h.route("prompt")).not.toHaveProperty("systemAppend");
		const promptGuidelines = ["existing rule"];
		await h.fire("before_agent_start", { systemPromptOptions: { promptGuidelines } });
		expect(promptGuidelines).toEqual(["existing rule", expect.stringContaining("<narrow_checkpoint>")]);
		// Re-running does not duplicate the guideline, and turning checkpoints off removes it.
		await h.fire("before_agent_start", { systemPromptOptions: { promptGuidelines } });
		expect(promptGuidelines).toHaveLength(2);
		await h.run("checkpoints off");
		await h.fire("before_agent_start", { systemPromptOptions: { promptGuidelines } });
		expect(promptGuidelines).toEqual(["existing rule"]);
		await h.run("checkpoints on");
		await h.fire("before_agent_start", { systemPromptOptions: { promptGuidelines } });
		expect(promptGuidelines).toHaveLength(2);

		session.appendMessage({ role: "system", content: "Base", timestamp: 1 });
		session.appendMessage({ role: "user", content: "Investigate " + WORDS, timestamp: 2 });

		const m1 = fauxAssistantMessage([
			{ type: "thinking", thinking: "**Opaque**", thinkingSignature: '{"id":"rs_1"}' },
			{ type: "text", text: "Checking next.\n\n<narrow_checkpoint>Confirmed hypothesis A from logs.</narrow_checkpoint>" },
		]);
		const end1 = await h.fire("message_end", { message: m1 });
		expect(JSON.stringify(end1?.message)).not.toContain("<narrow_checkpoint>");
		for (const ev of h.events.splice(0)) session.appendCustomEntry(ev.customType, ev.data);
		const e1Id = session.appendMessage(end1?.message ?? m1);
		await h.turnEnd(session.buildSessionProjection().entries, 10_000);
		for (const ev of h.events.splice(0)) session.appendCustomEntry(ev.customType, ev.data);

		// Record an off-branch checkpoint on a side branch, then branch back so only active-branch notes apply.
		session.appendMessage({ role: "user", content: "abandoned branch", timestamp: 3 });
		const sideId = session.appendMessage(fauxAssistantMessage("side"));
		session.appendCustomEntry("pi-narrow.checkpoint", { entryId: sideId, epoch: 0, summary: "OFF_BRANCH_SECRET" });
		session.branch(e1Id);
		await h.fire("session_tree");

		session.appendMessage({ role: "user", content: "step 2", timestamp: 4 });
		const m2 = fauxAssistantMessage([
			{ type: "text", text: "<narrow_checkpoint>Retained decision B in tail.</narrow_checkpoint>\n Applying fix." },
		]);
		const end2 = await h.fire("message_end", { message: m2 });
		for (const ev of h.events.splice(0)) session.appendCustomEntry(ev.customType, ev.data);
		const e2Id = session.appendMessage(end2?.message ?? m2);
		// Normal projection before swap omits checkpoints from outbound wire messages!
		expect(JSON.stringify(session.buildSessionProjection().messages)).not.toContain("Confirmed hypothesis A");
		expect(JSON.stringify(session.buildSessionProjection().messages)).not.toContain("Retained decision B");

		await h.turnEnd(session.buildSessionProjection().entries, 18_000);
		for (const ev of h.events) session.appendCustomEntry(ev.customType, ev.data);
		h.events.length = 0;
		await settle();
		// Fork received the active-branch off-wire checkpoint note, and excluded the abandoned branch!
		expect(JSON.stringify(forkInputs[0])).toContain("Confirmed hypothesis A");
		expect(JSON.stringify(forkInputs[0])).not.toContain("OFF_BRANCH_SECRET");

		// Adopt swap: retained entry e2 gets its checkpoint restored at its position via context_edit!
		session.appendMessage({ role: "user", content: "continue", timestamp: 5 });
		session.appendMessage(fauxAssistantMessage("ok"));
		const swap = await h.turnEnd(session.buildSessionProjection().entries, 19_000);
		for (const d of swap?.entries ?? []) {
			if (d.type === "compaction") session.appendCompaction(d.summary, d.firstKeptEntryId, 19_000, d.details);
			if (d.type === "context_edit") session.appendContextEdit(d.targetId, d.replacement);
		}
		expect(e1Id).not.toBe(e2Id);
		const postSwapWire = JSON.stringify(session.buildSessionProjection().messages);
		expect(postSwapWire).toContain("Checkpoint-aware synthesis");
		expect(postSwapWire).toContain("Retained decision B");
		// The dropped span's checkpoint must survive mechanically even though the fork document omits it.
		expect(postSwapWire).toContain("Confirmed hypothesis A");
		expect(postSwapWire).not.toContain("OFF_BRANCH_SECRET");
	});
});
