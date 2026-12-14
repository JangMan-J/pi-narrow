import { formatBytes } from "./config.ts";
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

/** Attach only exact handles and live operations; the document owns the narrative. */
export function withReferences(document: string, ledger: MechanicalLedger): string {
	const refs = ledger.recentRefs.map(r => `ref:${r.ref}`).filter(ref => !document.includes(ref));
	const dealers = Object.values(ledger.openDealers).map(d => `${d.dealerId} ${d.acceptedCount}/${d.milestones.length}`);
	return [
		document,
		...(refs.length ? [`Recall: ${refs.join(" ")}`] : []),
		...(dealers.length ? [`Open dealers: ${dealers.join(", ")}`] : []),
	].join("\n\n");
}

export const EMERGENCY_MARKER = "<!-- pi-narrow burst-fallback -->";

export function emergencySummary(ledger: MechanicalLedger, previous: string | undefined, users: string[]): string {
	// Keep the last synthesis once; rebuild emergency state from the current window.
	return [
		previous?.split(EMERGENCY_MARKER, 1)[0]?.trim(),
		EMERGENCY_MARKER,
		...users.slice(-3).map(text => `User: ${clip(text, 260)}`),
		renderLedgerBlock(ledger),
	].filter(Boolean).join("\n\n");
}
