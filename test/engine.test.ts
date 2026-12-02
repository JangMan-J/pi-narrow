import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	buildMechanicalPreview,
	buildProseTranscript,
	closeDealer,
	createEmptyLedger,
	EphemeralSliceStage,
	effectiveWindowBounds,
	extractSymbolOutline,
	loadConfig,
	NarrowArtifactStore,
	normalizeConfig,
	parseTokenCount,
	type RawTurn,
	recordToolResult,
	renderBatonSummary,
	renderLedgerBlock,
	resolveBatonModel,
	selectCut,
	spillThresholdForTool,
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
		expect(c.keepRecentTokens).toBe(30_000);
		expect(c.keepTail).toBe(true);
		expect(c.batonModel).toBe("meta/muse-ember-1.0");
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
	const turn = (id: string, role: RawTurn["role"], tokens: number): RawTurn => ({
		id,
		role,
		text: `${role} ${id}`,
		estimatedTokens: tokens,
		safeCutPoint: role === "user",
	});
	const turns = [
		turn("1", "user", 10),
		turn("2", "assistant", 10),
		turn("3", "user", 10),
		turn("4", "assistant", 10),
		turn("5", "user", 10),
		turn("6", "assistant", 10),
	];

	it("omits head when the tail is off", () => {
		const c = selectCut(turns, false, 20);
		expect(c.firstKeptId).toBeNull();
		expect(c.aged.length).toBe(6);
	});
	it("cuts on a user message and keeps about the requested tail", () => {
		const c = selectCut(turns, true, 20);
		expect(c.firstKeptId).toBe("5");
		expect(c.aged.map((t) => t.id)).toEqual(["1", "2", "3", "4"]);
	});
	it("never cuts when nothing has aged out", () => {
		expect(selectCut(turns, true, 1_000).firstKeptId).toBeNull();
	});
	it("feeds the helper prose only", () => {
		const prose = buildProseTranscript([
			{ ...turn("1", "user", 1), text: "use ~/pi" },
			{ ...turn("2", "toolResult", 1), text: "SECRET TOOL OUTPUT" },
			{ ...turn("3", "assistant", 1), text: "ok", toolCalls: [{ name: "read", label: "a.ts" }] },
		]);
		expect(prose).toContain("USER: use ~/pi");
		expect(prose).toContain("read(a.ts)");
		expect(prose).not.toContain("SECRET");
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
		expect(renderBatonSummary({ ledger: l, proseDigest: "- prefers ~/pi", epoch: 1, tokensBefore: 136_000, keptTokens: 30_000 })).toContain(
			"Conversational Prose Digest",
		);
	});
});

describe("baton model resolution", () => {
	const m = (provider: string, id: string, extra: object = {}) => ({ provider, id, api: "x", reasoning: false, ...extra }) as never;
	const all = [m("meta", "muse-ember-1.0"), m("meta", "muse-wonder-1.0"), m("anthropic", "claude-haiku-5-5"), m("anthropic", "claude-opus-5-5")];
	const lookup = { find: (p: string, id: string) => all.find((x: any) => x.provider === p && x.id === id), getAvailable: () => all };

	it("uses the configured default when available", () => {
		expect(resolveBatonModel("meta/muse-ember-1.0", "off", all[3], lookup)?.model.id).toBe("muse-ember-1.0");
	});
	it("falls back to the fastest same-provider model", () => {
		const r = resolveBatonModel("meta/not-there", "off", all[3], lookup);
		expect(r?.model.id).toBe("claude-haiku-5-5");
		expect(r?.source).toBe("same-provider-fast");
	});
	it("honors same and self", () => {
		expect(resolveBatonModel("same", "off", all[3], lookup)?.model.id).toBe("claude-opus-5-5");
		expect(resolveBatonModel("self", "off", all[3], lookup)?.model.id).toBe("claude-opus-5-5");
	});
});
