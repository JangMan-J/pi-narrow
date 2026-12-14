import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import {
	buildMechanicalPreview,
	closeDealer,
	createEmptyLedger,
	emergencySummary,
	EphemeralSliceStage,
	effectiveWindowBounds,
	extractSymbolOutline,
	loadConfig,
	NarrowArtifactStore,
	normalizeConfig,
	parseTokenCount,
	type WindowEntry,
	recordToolResult,
	withReferences,
	renderLedgerBlock,
	extractCheckpoint,
	saveConfig,
	selectCut,
	spillThresholdForTool,
	spillToolOutput,
	supportsEphemeralStaging,
} from "../src/engine/index.ts";

const dirs: string[] = [];
const tmp = () => {
	const d = mkdtempSync(join(tmpdir(), "narrow-"));
	dirs.push(d);
	return d;
};
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const code = Array.from({ length: 300 }, (_, i) =>
	i % 50 === 0 ? `export function fn${i}(a: number) {` : `  return a + ${i};`,
).join("\n");

describe("config", () => {
	it("ships the requested defaults", () => {
		const c = loadConfig(join(tmp(), "none.json"));
		expect(c.softCeilingTokens).toBe(136_000);
		expect(c.keepRecentBytes).toBe(120_000);
		expect(c.keepTail).toBe(true);
		expect(c.synthesisMaxTokens).toBe(8192);
	});
	it("converts v1 tail tokens once without reusing the helper model or losing thresholds", () => {
		const path = join(tmp(), "narrow.json");
		writeFileSync(path, JSON.stringify({
			version: 1, enabled: false, softCeilingTokens: 160000, hardCeilingTokens: 200000,
			keepRecentTokens: 65000, batonModel: "another/provider", batonThinkingLevel: "low", batonMaxTokens: 1200,
		}));
		const c = loadConfig(path);
		expect(c).toMatchObject({ version: 2, enabled: false, softCeilingTokens: 160000,
			hardCeilingTokens: 200000, keepRecentBytes: 260000, synthesisMaxTokens: 8192 });
		expect(c).not.toHaveProperty("batonModel");
		saveConfig(path, c);
		expect(loadConfig(path)).toEqual(c);
	});
	it("keeps hard above soft and parses shorthand", () => {
		const c = normalizeConfig({ softCeilingTokens: 100_000, hardCeilingTokens: 90_000 });
		expect(c.hardCeilingTokens).toBeGreaterThan(c.softCeilingTokens);
		expect(parseTokenCount("136k")).toBe(136_000);
		expect(parseTokenCount("0.2m")).toBe(200_000);
		expect(parseTokenCount("nope")).toBeUndefined();
	});
	it("scales ceilings down for small windows", () => {
		const b = effectiveWindowBounds(normalizeConfig({}), 128_000);
		expect(b.hardCeilingTokens).toBeLessThanOrEqual(105_000);
		expect(b.softCeilingTokens).toBeLessThan(b.hardCeilingTokens);
	});
	it("picks per-tool spill thresholds", () => {
		const c = normalizeConfig({});
		expect(spillThresholdForTool("read", c)).toBe(c.readSpillThresholdBytes);
		expect(spillThresholdForTool("grep", c)).toBe(c.searchSpillThresholdBytes);
		expect(spillThresholdForTool("bash", c)).toBe(c.spillThresholdBytes);
	});
});

describe("artifact store", () => {
	it("dedupes identical output and recalls ranges", () => {
		const s = new NarrowArtifactStore(":memory:");
		const a = s.put(code, { toolName: "bash" });
		const b = s.put(code, { toolName: "bash" });
		expect(b.ref).toBe(a.ref);
		const r = s.recall({ ref: `ref:${a.ref}`, startLine: 51, endLine: 53 });
		expect(r.text).toContain("fn50");
		expect(r.returnedLines).toBe(3);
		s.close();
	});
	it("finds query lines with context", () => {
		const s = new NarrowArtifactStore(":memory:");
		const m = s.put(code, { toolName: "bash" });
		const r = s.recall({ ref: m.ref, query: "fn150", contextLines: 1 });
		expect(r.text).toContain("fn150");
		expect(r.returnedLines).toBeLessThanOrEqual(3);
		s.close();
	});
	it("flags a stale snapshot when the live file changed", () => {
		const dir = tmp();
		const file = join(dir, "a.ts");
		writeFileSync(file, code);
		const s = new NarrowArtifactStore(":memory:");
		const m = s.put(code, { toolName: "read", sourcePath: file });
		writeFileSync(file, `${code}\n// changed`);
		const r = s.recall({ ref: m.ref, startLine: 1, endLine: 2 });
		expect(r.staleSource).toBeDefined();
		expect(r.text).toContain("stale snapshot");
		s.close();
	});
	it("reports unknown refs", () => {
		const s = new NarrowArtifactStore(":memory:");
		expect(s.recall({ ref: "deadbeef" }).found).toBe(false);
		s.close();
	});
});

describe("mechanical previews", () => {
	it("outlines a read with spans", () => {
		const s = new NarrowArtifactStore(":memory:");
		const m = s.put(code, { toolName: "read" });
		const p = buildMechanicalPreview({ toolName: "read", rawText: code, meta: m });
		expect(p).toContain(`ref:${m.ref}`);
		expect(p).toContain("fn50");
		expect(p.split("\n").length).toBeLessThan(25);
		expect(extractSymbolOutline(code.split("\n")).length).toBe(6);
		s.close();
	});
	it("groups grep hits by file", () => {
		const raw = ["a.ts:10:foo", "a.ts:20:foo", "b.ts:5:foo"].join("\n");
		const s = new NarrowArtifactStore(":memory:");
		const p = buildMechanicalPreview({ toolName: "grep", rawText: raw, meta: s.put(raw, { toolName: "grep" }) });
		expect(p).toContain("a.ts (L10, L20)");
		expect(p).toContain("b.ts (L5)");
		s.close();
	});
	it("keeps head, errors and tail of a shell flood", () => {
		const raw = Array.from({ length: 2000 }, (_, i) => (i === 1000 ? "FATAL: boom" : `line ${i}`)).join("\n");
		const s = new NarrowArtifactStore(":memory:");
		const p = buildMechanicalPreview({ toolName: "bash", rawText: raw, meta: s.put(raw, { toolName: "bash" }), isError: true });
		expect(p).toContain("FATAL: boom");
		expect(p).toContain("line 1999");
		expect(p.length).toBeLessThan(raw.length / 4);
		s.close();
	});
});

describe("ephemeral stage", () => {
	it("serves a slice then drops it on edit or ttl", () => {
		const st = new EphemeralSliceStage({ maxTotalBytes: 10_000, ttlTurns: 2 });
		st.stage({ path: "/x/a.ts", ref: "r1", text: "hello" });
		expect(st.render()).toContain("hello");
		st.advanceTurn();
		expect(st.render()).toContain("hello");
		st.advanceTurn();
		expect(st.render()).toBeUndefined();
		st.stage({ path: "/x/a.ts", ref: "r1", text: "hello" });
		st.evict("/x/a.ts");
		expect(st.render()).toBeUndefined();
	});
	it("refuses slices over budget", () => {
		const st = new EphemeralSliceStage({ maxTotalBytes: 10, ttlTurns: 2 });
		expect(st.stage({ path: "/x/a.ts", ref: "r", text: "x".repeat(100) })).toBe(false);
	});
});

describe("ledger and cut", () => {
	it("counts multibyte payloads, keeps a complete exchange or none, and allows cutting active runs when overlap is zero", () => {
		const entries: WindowEntry[] = [
			{ id: "a", messages: [{ role: "user", content: "older", timestamp: 1 }] },
			{ id: "b", messages: [{ role: "user", content: "é", timestamp: 2 }] },
			{ id: "c", messages: [fauxAssistantMessage([
				{ type: "thinking", thinking: "hidden", thinkingSignature: "large".repeat(1000) },
				{ type: "text", text: "🚲", textSignature: "hidden" },
			])] },
		];
		expect(selectCut(entries, 6, false)).toBe(1);
		expect(selectCut(entries, 5, false)).toBe(3);
		expect(selectCut(entries, 0, true)).toBe(3);
		expect(selectCut(entries, 11, false)).toBe(0);
	});
	it("charges arguments and previews, not hidden tool details or signatures", () => {
		const call = { ...fauxToolCall("ls", { path: "é" }, { id: "x" }), thoughtSignature: "z".repeat(999) };
		const entries: WindowEntry[] = [
			{ id: "u", messages: [{ role: "user", content: "?", timestamp: 1 }] },
			{ id: "a", messages: [fauxAssistantMessage(call)] },
			{ id: "r", messages: [{ role: "toolResult", toolName: "ls", toolCallId: "x", isError: false,
				content: [{ type: "text", text: "ref:test" }], details: { bulk: "z".repeat(999) }, timestamp: 2 }] },
		];
		const bytes = Buffer.byteLength('?xls{"path":"é"}xlsref:test');
		expect(selectCut(entries, bytes, false)).toBe(0);
		// 1 byte short of u+a+r still fits the completed tool batch [a, r]!
		expect(selectCut(entries, bytes - 1, false)).toBe(1);
		expect(selectCut(entries, 4, false)).toBe(3);
	});
	it("does not cut between an outstanding call and its result when a steer intervenes", () => {
		const entries: WindowEntry[] = [
			{ id: "u", messages: [{ role: "user", content: "start", timestamp: 1 }] },
			{ id: "a", messages: [fauxAssistantMessage(fauxToolCall("ls", {}, { id: "abc" }))] },
			{ id: "steer", messages: [{ role: "user", content: "go on", timestamp: 2 }] },
			{ id: "r", messages: [{ role: "toolResult", toolName: "ls", toolCallId: "abc",
				isError: false, content: [{ type: "text", text: "done" }], timestamp: 3 }] },
		];
		expect(selectCut(entries, 15, false)).toBe(4);
		expect(selectCut(entries, 24, true)).toBe(1);
		expect(selectCut(entries, 0, true)).toBe(4);
	});
	it("carries one document across repeated emergencies, not a stack of fallback ledgers", () => {
		const ledger = createEmptyLedger();
		const previous = emergencySummary(ledger, "Original handoff", ["old"]);
		const next = emergencySummary(ledger, previous, ["new"]);
		expect(next).toContain("Original handoff");
		expect(next).toContain("new");
		expect(next.match(/burst-fallback/g)).toHaveLength(1);
	});
	it("tracks files, errors and dealer slots mechanically", () => {
		let l = createEmptyLedger();
		l = recordToolResult(l, "read", { path: "a.ts" }, { isError: false });
		l = recordToolResult(l, "edit", { path: "a.ts" }, { isError: false });
		l = recordToolResult(l, "bash", {}, { isError: true, errorText: "exit 1: nope" });
		l = recordToolResult(l, "mcp__jing__jing_assign", { dealerId: "d1", milestones: ["add table", "wire hook"] }, { isError: false });
		l = recordToolResult(l, "mcp__jing__jing_review", { dealerId: "d1", decision: "accept" }, { isError: false });
		const block = renderLedgerBlock(l);
		expect(block).toContain("`a.ts`");
		expect(block).toContain("d1: 1/2 accepted");
		expect(block).toContain("exit 1: nope");
		expect(renderLedgerBlock(closeDealer(l, "d1"))).not.toContain("d1:");
		expect(withReferences("continue", l)).toBe("continue\n\nOpen dealers: d1 1/2");
		expect(withReferences("continue", closeDealer(l, "d1"))).toBe("continue");
	});

	it("cuts at completed tool batches within a single user prompt while preserving call/result pairs and steers", () => {
		const batch = (n: number): WindowEntry[] => {
			const id = `call_${n}`;
			return [
				{ id: `a${n}`, messages: [fauxAssistantMessage(fauxToolCall("bash", { cmd: `step-${n}` }, { id }), { stopReason: "toolUse" })] },
				...(n === 2 ? [{ id: "steer2", messages: [{ role: "user" as const, content: "keep going", timestamp: 20 }] }] : []),
				{ id: `r${n}`, messages: [{ role: "toolResult" as const, toolName: "bash", toolCallId: id, isError: false,
					content: [{ type: "text" as const, text: "x".repeat(400) }], timestamp: 21 }] },
			];
		};
		const entries: WindowEntry[] = [
			{ id: "u0", messages: [{ role: "user", content: "long autonomous task", timestamp: 1 }] },
			...batch(1),
			...batch(2),
			...batch(3),
		];
		// Overlap off during active run: cuts after batch 3 rather than pinning u0..r3 into the tail.
		expect(selectCut(entries, 0, true)).toBe(entries.length);
		// Budget fits only batch 3 (~430 bytes): cuts right at a3, never splitting steer2/r2 from a2.
		expect(entries[selectCut(entries, 500, true)]?.id).toBe("a3");
		// Budget fits batches 2 (including steer2) and 3 (~900 bytes): cuts at a2, never at steer2 or r2.
		expect(entries[selectCut(entries, 950, true)]?.id).toBe("a2");
	});

	it("skips ephemeral read staging on prefix-bound OpenAI Responses reasoning models", () => {
		const store = new NarrowArtifactStore(":memory:");
		const stage = new EphemeralSliceStage({ maxTotalBytes: 49_152, ttlTurns: 2 });
		const config = normalizeConfig({ stageReadSlices: true, readSpillThresholdBytes: 1024 });
		const codexModel = { api: "openai-codex-responses", reasoning: true };
		const claudeModel = { api: "anthropic-messages", reasoning: true };

		expect(supportsEphemeralStaging(codexModel)).toBe(false);
		expect(supportsEphemeralStaging(claudeModel)).toBe(true);

		const codexSpill = spillToolOutput({
			toolName: "read", input: { path: "big.ts" }, rawText: code, isError: false,
			config, store: () => store, stage, model: codexModel,
		});
		expect(codexSpill?.staged).toBe(false);
		expect(stage.render()).toBeUndefined();

		const claudeSpill = spillToolOutput({
			toolName: "read", input: { path: "big.ts" }, rawText: code, isError: false,
			config, store: () => store, stage, model: claudeModel,
		});
		expect(claudeSpill?.staged).toBe(true);
		expect(stage.render()).toContain("fn50");
		store.close();
	});

	it("extracts <narrow_checkpoint> off assistant text while leaving signed thinking and tool calls intact", () => {
		const call = fauxToolCall("bash", { command: "ls" }, { id: "c1" });
		const msg = fauxAssistantMessage([
			{ type: "thinking", thinking: "**Heading**", thinkingSignature: '{"id":"rs_1"}' },
			{ type: "text", text: "<narrow_checkpoint>Ruled out cache drift; checking staging TTL.</narrow_checkpoint>" },
			call,
		], { stopReason: "toolUse" });
		const extracted = extractCheckpoint(msg);
		expect(extracted?.summary).toBe("Ruled out cache drift; checking staging TTL.");
		expect(extracted?.message.content).toEqual([
			{ type: "thinking", thinking: "**Heading**", thinkingSignature: '{"id":"rs_1"}' },
			call,
		]);
	});
});
