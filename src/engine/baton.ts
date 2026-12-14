import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Api, AssistantMessage, Message, Model, ModelThinkingLevel, SimpleStreamOptions, Usage } from "@earendil-works/pi-ai";
import { defaultAgentDir, effectiveWindowBounds, type NarrowConfig } from "./config.ts";
import { measureWindow } from "./fit.ts";
import { emergencySummary, estimateTextTokens, type MechanicalLedger, withReferences } from "./ledger.ts";
import { blockText, isExchangeStart, prefixHash, selectCut, type WindowEntry } from "./turns.ts";

export function synthesisPrompt(): string {
	const path = join(defaultAgentDir(), "narrow", "synthesis.md");
	try {
		const prompt = readFileSync(path, "utf8");
		if (prompt.trim()) return prompt;
	} catch {
		// Missing or unreadable: still usable from a read-only installation.
	}
	const bundled = readFileSync(new URL(import.meta.url.endsWith(".ts") ? "../../synthesis.md" : "../../../synthesis.md", import.meta.url), "utf8");
	try {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, bundled, { flag: "wx" });
	} catch {
		// Exclusive creation preserves blank files, concurrent edits and upgrades.
	}
	return bundled;
}

export type CompleteFn = (
	model: Model<Api>,
	context: { messages: Message[] },
	options: SimpleStreamOptions,
) => Promise<AssistantMessage>;

export interface Boundary {
	config: NarrowConfig;
	model: Model<Api>;
	thinkingLevel?: ModelThinkingLevel;
	options?: SimpleStreamOptions;
	entries: WindowEntry[];
	messages: readonly Message[];
	/** Last reported input, not including the newest reply and its results. */
	tokens: number;
	active: boolean;
	ledger: MechanicalLedger;
	previous?: string;
	estimate: (message: Message) => number;
	/** Includes host-specific wrapping and any re-emitted opening anchor. */
	replacementTokens: (document: string) => number;
	ephemeral?: string;
	/** Active-branch reasoning checkpoint notes by assistant entry id; dropped-span notes are carried into the summary verbatim. */
	checkpoints?: ReadonlyMap<string, string>;
	/** When true, hard ceiling without a usable synthesis asks the host to run normal compaction instead of emergencySummary. */
	delegateHardCompaction?: boolean;
	complete: CompleteFn;
	recordUsage: (usage: Usage, durationMs: number) => void;
}

export type SynthesisEvent =
	| { kind: "started"; target: string; tokens: number; budget: number }
	| { kind: "ready"; duration: number; input: number; cached: number; output: number; document: string }
	| { kind: "failed" | "discarded" | "held"; reason: string };

interface Job {
	abort: AbortController;
	count: number;
	hash: string;
	target: string;
	cut: number;
	document?: string;
}

export interface Swap {
	firstKeptId: string | null;
	summary: string;
	estimated: number;
	cut: number;
	fallback: boolean;
}

export type BoundaryDecision =
	| { kind: "swap"; swap: Swap }
	| { kind: "compact"; reason: string }
	| undefined;

/** Dropped-span checkpoint notes survive the swap verbatim, independent of what the synthesizer chose to restate. */
function carryCheckpoints(
	summary: string,
	entries: readonly WindowEntry[],
	cut: number,
	checkpoints?: ReadonlyMap<string, string>,
): string {
	if (!checkpoints || checkpoints.size === 0) return summary;
	const carried: string[] = [];
	for (const entry of entries.slice(0, cut)) {
		const note = checkpoints.get(entry.id);
		if (note) carried.push(note);
	}
	if (carried.length === 0) return summary;
	return summary + "\n\nReasoning checkpoints from earlier turns:\n" + carried.map(n => `- ${n}`).join("\n");
}

/** One in-flight or ready document per conversation. Launch and adoption are evaluated distinctly. */
export class SynthesisWindow {
	private job?: Job;
	note = "idle";

	constructor(private readonly report?: (event: SynthesisEvent) => void) {}

	get busy() { return this.job !== undefined; }
	get ready() { return this.job?.document !== undefined; }

	private clear(note: string) {
		this.job?.abort.abort();
		this.job = undefined;
		this.note = note;
	}

	cancel(reason = "idle") {
		const job = this.job;
		this.clear(reason);
		if (job) this.report?.({ kind: "discarded", reason });
	}

	private hold(reason: string): undefined {
		const note = "holding window (" + reason + ")";
		if (this.note === note) return;
		this.note = note;
		this.report?.({ kind: "held", reason });
	}

	private validateActiveJob(model: Model<Api>, entries: readonly WindowEntry[]): boolean {
		if (model.api === "pi-virtual") {
			this.cancel("select a physical model");
			return false;
		}
		const target = model.provider + "/" + model.id;
		if (this.job && target !== this.job.target) {
			this.cancel("target model changed");
			return false;
		}
		if (this.job && (entries.length < this.job.count || prefixHash(entries, this.job.count) !== this.job.hash)) {
			this.cancel("snapshot changed");
			return false;
		}
		return true;
	}

	/** Adopt a ready document immediately if branch, model, snapshot, and physical space-saving fit hold. */
	adoptReady(b: Pick<Boundary, "model" | "entries" | "tokens" | "ledger" | "estimate" | "replacementTokens" | "ephemeral" | "checkpoints">): Swap | undefined {
		if (!this.validateActiveJob(b.model, b.entries)) return;
		if (!this.job?.document) return;

		const size = measureWindow(b.entries, b.tokens, b.estimate);
		const limit = b.model.contextWindow || Infinity;
		const extra = estimateTextTokens(b.ephemeral ?? "");
		const cut = this.job.cut;
		const summary = carryCheckpoints(withReferences(this.job.document, b.ledger), b.entries, cut, b.checkpoints);
		const projected = size.project(cut, b.replacementTokens(summary));

		const rejectReason =
			cut <= size.firstConversation
				? "no replaceable history"
				: projected >= size.unmodified
					? "replacement would not save space"
					: projected + extra >= limit
						? "replacement would exceed context"
						: size.trailing + b.replacementTokens(summary) + extra >= limit
							? "replacement would exceed context"
							: undefined;
		if (rejectReason) {
			this.cancel(rejectReason);
			return;
		}

		this.clear("swapped epoch " + String(b.ledger.epoch + 1));
		return { firstKeptId: b.entries[cut]?.id ?? null, summary, estimated: projected + extra, cut, fallback: false };
	}

	/** Full boundary evaluation returning an adopted swap, host compaction delegation, or undefined (after launching/holding). */
	decide(b: Boundary, prepareOnly = false): BoundaryDecision {
		const { config, model, entries, tokens } = b;
		if (!this.validateActiveJob(model, entries)) return;

		const { softCeilingTokens, hardCeilingTokens } = effectiveWindowBounds(config, model.contextWindow);
		const hard = tokens >= hardCeilingTokens;
		const emergencyCut = hard ? this.job?.cut : undefined;

		if (this.job?.document && !prepareOnly) {
			const swap = this.adoptReady(b);
			if (swap) return { kind: "swap", swap };
		}
		if (this.job && prepareOnly) return;
		if (this.job && !this.job.document && !hard) return;
		if (!prepareOnly && !this.job && tokens < softCeilingTokens) return;

		const size = measureWindow(entries, tokens, b.estimate);
		const limit = model.contextWindow || Infinity;
		const extra = estimateTextTokens(b.ephemeral ?? "");
		const margin = Math.min(hardCeilingTokens - softCeilingTokens, softCeilingTokens * 0.05);
		const launchFit = (cut: number, added: number, checkMargin: boolean): number | string => {
			const projected = size.project(cut, added);
			if (cut <= size.firstConversation) return "no replaceable history";
			if (projected >= size.unmodified) return "replacement would not save space";
			if (projected + extra >= limit) return "replacement would exceed context";
			// The live tail stays verbatim after the swap; if it alone fills the window, no cut helps.
			if (size.trailing + added + extra >= limit) return "replacement would exceed context";
			if (checkMargin && projected >= softCeilingTokens && size.unmodified - projected < margin && size.unmodified + extra < limit) {
				return "savings too small above soft ceiling";
			}
			return projected + extra;
		};

		const cut = emergencyCut ?? selectCut(entries, config.keepTail ? config.keepRecentTokens : 0, b.active, b.estimate);
		if (hard) {
			if (this.job) this.cancel("hard ceiling reached before synthesis finished");
			if (prepareOnly) {
				this.hold("hard ceiling reached");
				return;
			}
			if (b.delegateHardCompaction) {
				const check = launchFit(cut, b.replacementTokens("") + 256, true);
				if (typeof check === "string") {
					this.hold("hard ceiling, compaction skipped: " + check);
					return;
				}
				const reason = "Hard ceiling reached without a usable synthesis — running Pi compaction";
				this.note = "delegated to Pi compaction";
				return { kind: "compact", reason };
			}
			const users = entries.slice(0, cut).filter(isExchangeStart)
				.map(e => blockText(e.messages.find(m => m.role === "user")?.content));
			const summary = carryCheckpoints(emergencySummary(b.ledger, b.previous, users), entries, cut, b.checkpoints);
			const estimated = launchFit(cut, b.replacementTokens(summary), true);
			if (typeof estimated === "string") {
				this.hold("hard ceiling, fallback skipped: " + estimated);
				return;
			}
			this.clear("burst fallback epoch " + String(b.ledger.epoch + 1));
			return { kind: "swap", swap: { firstKeptId: entries[cut]?.id ?? null, summary, estimated, cut, fallback: true } };
		}

		const projected = launchFit(cut, b.replacementTokens("") + 256, !prepareOnly);
		if (typeof projected === "string") {
			this.hold(projected);
			return;
		}
		const prompt = synthesisPrompt();
		const maxTokens = Math.min(config.synthesisMaxTokens, model.maxTokens || Infinity);
		if (size.unmodified + estimateTextTokens(prompt) + maxTokens > limit) {
			this.hold("fork would exceed context");
			return;
		}

		const target = model.provider + "/" + model.id;
		const job: Job = { abort: new AbortController(), count: entries.length, hash: prefixHash(entries), target, cut };
		this.job = job;
		this.note = "preparing via " + model.id;
		this.report?.({ kind: "started", target, tokens, budget: maxTokens });
		void this.run(job, b, prompt, maxTokens).catch(error => {
			if (this.job !== job) return;
			const reason = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").slice(0, 300);
			this.clear("synthesis failed: " + reason);
			this.report?.({ kind: "failed", reason });
		});
		return undefined;
	}

	boundary(b: Boundary, prepareOnly = false): Swap | undefined {
		const decision = this.decide(b, prepareOnly);
		return decision?.kind === "swap" ? decision.swap : undefined;
	}

	private async run(job: Job, b: Boundary, prompt: string, maxTokens: number) {
		const started = Date.now();
		const useLowEffort = Boolean(b.model.reasoning || (b.thinkingLevel && b.thinkingLevel !== "off"));
		// Keep the tool declarations and session cache key, but isolate continuation state.
		// completeSimple is a single provider call, not an agent loop: no tools can run.
		const response = await b.complete(b.model, {
			messages: [...b.messages, { role: "user", content: prompt, timestamp: started }],
		}, {
			...b.options,
			...(useLowEffort ? { reasoning: "low" } : {}),
			// Pi gives an isolated WebSocket a fresh routing id. SSE keeps session
			// affinity without sharing the foreground socket or its continuation.
			transport: "sse",
			deferred: false,
			disableContinuation: true,
			maxTokens,
			signal: job.abort.signal,
		});
		if (this.job !== job) return;
		const duration = Date.now() - started;
		b.recordUsage(response.usage, duration);
		if (response.stopReason !== "stop") {
			throw new Error(response.errorMessage || "incomplete document (" + response.stopReason + ")");
		}
		if (response.content.some(block => block.type === "toolCall")) throw new Error("document contains a tool call");
		const document = blockText(response.content).trim();
		if (!document) throw new Error("empty document");
		job.document = document;
		this.note = "ready (" + String(duration) + "ms, " + b.model.id + ")";
		const { input, cacheRead, cacheWrite, output } = response.usage;
		this.report?.({ kind: "ready", duration, document, input: input + cacheRead + cacheWrite, cached: cacheRead, output });
	}
}
