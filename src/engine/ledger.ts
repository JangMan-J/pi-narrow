import { formatBytes, formatTokens } from "./config.ts";
import type { ArtifactMeta } from "./store.ts";

export interface ReadRecord {
	path: string;
	ref?: string;
	sha256?: string;
	lines?: number;
	lastTurn: number;
}

export interface EditRecord {
	path: string;
	op: "edit" | "write";
	lastTurn: number;
}

export interface DealerFamiliarity {
	dealerId: string;
	milestones: string[];
	acceptedCount: number;
	verifiedUpToSha?: string;
	notes: string[];
	refs: string[];
}

/** Zero-LLM facts, updated by plain code after every tool call. Never paraphrased. */
export interface MechanicalLedger {
	epoch: number;
	turnCount: number;
	filesRead: ReadRecord[];
	filesEdited: EditRecord[];
	recentRefs: ArtifactMeta[];
	recentErrors: string[];
	openDealers: Record<string, DealerFamiliarity>;
	lastProseDigest?: string;
}

export interface RawTurn {
	id: string;
	role: "user" | "assistant" | "toolResult" | "other";
	text: string;
	toolCalls?: Array<{ name: string; label?: string }>;
	estimatedTokens: number;
	/** True where a cut may begin: a user message (never between a tool call and its result). */
	safeCutPoint: boolean;
}

export function createEmptyLedger(): MechanicalLedger {
	return { epoch: 0, turnCount: 0, filesRead: [], filesEdited: [], recentRefs: [], recentErrors: [], openDealers: {} };
}

export function estimateTextTokens(text: string): number {
	return text ? Math.max(1, Math.ceil(text.length / 4)) : 0;
}

function clip(text: string, max: number): string {
	const clean = text.replace(/\s+/g, " ").trim();
	return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
}

function dealerIdOf(args: Record<string, unknown> | undefined): string | undefined {
	if (typeof args?.dealerId === "string") return args.dealerId;
	if (typeof args?.dealer === "string") return args.dealer;
	return undefined;
}

export function recordToolResult(
	ledger: MechanicalLedger,
	toolName: string,
	args: Record<string, unknown> | undefined,
	opts: { isError: boolean; spilled?: ArtifactMeta; errorText?: string },
): MechanicalLedger {
	const next: MechanicalLedger = {
		...ledger,
		filesRead: [...ledger.filesRead],
		filesEdited: [...ledger.filesEdited],
		recentRefs: [...ledger.recentRefs],
		recentErrors: [...ledger.recentErrors],
		openDealers: { ...ledger.openDealers },
	};
	const lower = toolName.toLowerCase();
	const path = typeof args?.path === "string" ? args.path : typeof args?.file_path === "string" ? args.file_path : undefined;

	if (!opts.isError && (lower === "read" || lower.endsWith("jing_read")) && path) {
		next.filesRead = next.filesRead.filter((r) => r.path !== path);
		next.filesRead.push({
			path,
			lastTurn: next.turnCount,
			...(opts.spilled ? { ref: opts.spilled.ref, lines: opts.spilled.lineCount } : {}),
			...(opts.spilled?.sourceSha256 ? { sha256: opts.spilled.sourceSha256 } : {}),
		});
		if (next.filesRead.length > 24) next.filesRead.shift();
	}
	if (!opts.isError && (lower === "edit" || lower === "write") && path) {
		next.filesEdited = next.filesEdited.filter((e) => e.path !== path);
		next.filesEdited.push({ path, op: lower === "write" ? "write" : "edit", lastTurn: next.turnCount });
		if (next.filesEdited.length > 24) next.filesEdited.shift();
	}
	if (opts.spilled) {
		next.recentRefs = next.recentRefs.filter((r) => r.ref !== opts.spilled!.ref);
		next.recentRefs.push(opts.spilled);
		if (next.recentRefs.length > 16) next.recentRefs.shift();
	}
	if (opts.isError && opts.errorText) {
		const line = `${toolName}: ${clip(opts.errorText, 160)}`;
		if (!next.recentErrors.includes(line)) next.recentErrors.push(line);
		if (next.recentErrors.length > 6) next.recentErrors.shift();
	}

	// Jing Ring 1: deterministic Dealer familiarity (3-5 word milestone captions from jing_assign).
	const dealerId = dealerIdOf(args);
	if (!opts.isError && dealerId && lower.endsWith("jing_assign")) {
		const ms = Array.isArray(args?.milestones) ? (args!.milestones as unknown[]) : [];
		next.openDealers[dealerId] = {
			dealerId,
			milestones: ms.filter((m): m is string => typeof m === "string" && m.trim() !== "").slice(0, 12),
			acceptedCount: 0,
			notes: [],
			refs: [],
		};
	} else if (!opts.isError && dealerId && lower.endsWith("jing_review") && next.openDealers[dealerId]) {
		const decision = typeof args?.decision === "string" ? args.decision.toLowerCase() : "";
		if (decision === "reject") delete next.openDealers[dealerId];
		else if (decision === "accept") {
			next.openDealers[dealerId] = { ...next.openDealers[dealerId]!, acceptedCount: next.openDealers[dealerId]!.acceptedCount + 1 };
		}
	}
	return next;
}

/** Call when a Dealer's Receipt seals: its slot drops to zero bytes on the next swap. */
export function closeDealer(ledger: MechanicalLedger, dealerId: string): MechanicalLedger {
	if (!ledger.openDealers[dealerId]) return ledger;
	const openDealers = { ...ledger.openDealers };
	delete openDealers[dealerId];
	return { ...ledger, openDealers };
}

/**
 * Choose where a swap cuts. keepTail=false: no tail (firstKeptId null, clean baton).
 * keepTail=true: keep roughly keepRecentTokens, starting at a user message.
 */
export function selectCut(
	turns: readonly RawTurn[],
	keepTail: boolean,
	keepRecentTokens: number,
): { firstKeptId: string | null; aged: readonly RawTurn[]; keptTokens: number; totalTokens: number } {
	const totalTokens = turns.reduce((s, t) => s + t.estimatedTokens, 0);
	if (!keepTail || turns.length === 0) return { firstKeptId: null, aged: turns, keptTokens: 0, totalTokens };

	let kept = 0;
	let cut = -1;
	for (let i = turns.length - 1; i >= 0; i--) {
		kept += turns[i]!.estimatedTokens;
		if (turns[i]!.safeCutPoint && kept >= keepRecentTokens) {
			cut = i;
			break;
		}
	}
	// Never cut at index 0 (nothing aged out) — fall back to a clean baton.
	if (cut <= 0) return { firstKeptId: null, aged: turns, keptTokens: 0, totalTokens };
	return {
		firstKeptId: turns[cut]!.id,
		aged: turns.slice(0, cut),
		keptTokens: turns.slice(cut).reduce((s, t) => s + t.estimatedTokens, 0),
		totalTokens,
	};
}

/**
 * Where a swap keeps from. The prose digest covers every turn up to `preparedThroughId`; the verbatim tail must
 * cover everything after it, so nothing falls in the gap. That means keeping from the first turn after the prep,
 * except never starting on a tool result (its call is in the prepared-through assistant turn, which starts the tail
 * instead). Mid-run, the current exchange's user message is kept too, so a long request is never left to a clipped
 * prose summary. With no prep at all (burst fallback) there is nothing to be complementary to: keep the current
 * exchange mid-run, otherwise a clean baton.
 */
export function chooseKeepFrom(o: {
	stagedFirstKeptId: string | null;
	preparedThroughId?: string;
	turns: readonly RawTurn[];
	midRun: boolean;
}): string | null {
	if (o.stagedFirstKeptId) return o.stagedFirstKeptId;
	const at = o.preparedThroughId ? o.turns.findIndex((t) => t.id === o.preparedThroughId) : -1;
	let idx: number | undefined;
	if (at >= 0 && at + 1 < o.turns.length) {
		idx = o.turns[at + 1]!.role === "toolResult" ? at : at + 1;
	}
	if (o.midRun) {
		const lastUser = o.turns.findLastIndex((t) => t.role === "user");
		if (lastUser >= 0) idx = idx === undefined ? lastUser : Math.min(idx, lastUser);
	}
	return idx === undefined ? null : o.turns[idx]!.id;
}

/** Prose only: user and assistant text plus tiny call markers. Tool output and thinking never reach the helper. */
export function buildProseTranscript(aged: readonly RawTurn[], maxChars = 48_000): string {
	const lines: string[] = [];
	for (const t of aged) {
		if (t.role === "user" && t.text.trim()) lines.push(`USER: ${clip(t.text, 2400)}`);
		else if (t.role === "assistant") {
			const marks = t.toolCalls?.length ? ` [${t.toolCalls.map((c) => (c.label ? `${c.name}(${c.label})` : c.name)).join(", ")}]` : "";
			if (t.text.trim() || marks) lines.push(`ASSISTANT: ${clip(t.text, 2400)}${marks}`);
		}
	}
	const joined = lines.join("\n\n");
	return joined.length <= maxChars ? joined : `... [earlier prose truncated] ...\n\n${joined.slice(-maxChars)}`;
}

export function buildBatonPrompts(previousDigest: string | undefined, prose: string): { systemPrompt: string; userPrompt: string } {
	const systemPrompt = [
		"You maintain a tight conversational baton digest for a sliding-window session.",
		"Summarize STRICTLY the human<->assistant prose: user intent, corrections, preferences, rejected alternatives, agreed trade-offs, open questions.",
		"Do NOT list file paths, commit SHAs, ref:<hash> IDs, line numbers, or live task/dealer statuses; deterministic code renders those separately.",
		"Dense markdown bullets, 150-380 words, no preamble.",
	].join(" ");
	const parts: string[] = [];
	if (previousDigest?.trim()) parts.push(`## Prior Digest\n${previousDigest.trim()}`);
	parts.push(`## Aged-Out Prose To Fold In\n${prose || "(none)"}`);
	parts.push("Return the updated digest only.");
	return { systemPrompt, userPrompt: parts.join("\n\n") };
}

export function renderLedgerBlock(ledger: MechanicalLedger): string {
	const out: string[] = ["### Mechanical Ledger (exact)"];
	const dealers = Object.values(ledger.openDealers);
	if (dealers.length) {
		out.push("- **Open Dealers:**");
		for (const d of dealers) {
			const sha = d.verifiedUpToSha ? ` • verified:${d.verifiedUpToSha.slice(0, 8)}` : "";
			const ms = d.milestones.length ? ` [${d.milestones.join(" → ")}]` : "";
			out.push(`  - ${d.dealerId}: ${d.acceptedCount}/${d.milestones.length || "?"} accepted${sha}${ms}`);
		}
	}
	if (ledger.filesEdited.length) out.push(`- **Modified files:** ${ledger.filesEdited.map((f) => `\`${f.path}\``).join(", ")}`);
	if (ledger.filesRead.length) {
		out.push(`- **Inspected files:** ${ledger.filesRead.slice(-12).map((r) => `\`${r.path}\`${r.ref ? ` (ref:${r.ref})` : ""}`).join(", ")}`);
	}
	if (ledger.recentRefs.length) {
		out.push("- **Spilled artifacts (`recall`):**");
		for (const r of ledger.recentRefs.slice(-10)) {
			out.push(`  - \`ref:${r.ref}\` (${r.toolName}: ${r.sourcePath ?? r.label ?? "output"}, ${r.lineCount}L, ${formatBytes(r.byteLen)})`);
		}
	}
	if (ledger.recentErrors.length) {
		out.push("- **Recent errors:**");
		for (const e of ledger.recentErrors.slice(-4)) out.push(`  - ${e}`);
	}
	return out.join("\n");
}

export function renderBatonSummary(opts: {
	ledger: MechanicalLedger;
	proseDigest: string;
	epoch: number;
	tokensBefore: number;
	keptTokens: number;
	fallback?: boolean;
}): string {
	const mode = opts.fallback ? "burst-fallback" : `epoch ${opts.epoch}`;
	const tail = opts.keptTokens > 0 ? `kept ~${formatTokens(opts.keptTokens)} tail` : "clean baton";
	return [
		`<!-- pi-narrow ${mode} • before ${formatTokens(opts.tokensBefore)} • ${tail} -->`,
		renderLedgerBlock(opts.ledger),
		"### Conversational Prose Digest",
		opts.proseDigest.trim() || "- (no prior prose constraints)",
	].join("\n\n");
}

export function fallbackProse(ledger: MechanicalLedger, recentUserPrompts: readonly string[]): string {
	const parts: string[] = [];
	if (ledger.lastProseDigest?.trim()) parts.push(ledger.lastProseDigest.trim());
	if (recentUserPrompts.length) {
		parts.push("- **Recent user requests (verbatim, helper had not finished):**");
		for (const p of recentUserPrompts.slice(-3)) parts.push(`  - ${clip(p, 260)}`);
	}
	return parts.length ? parts.join("\n") : "- Burst fallback swapped before the prose helper finished; files/refs preserved above.";
}
