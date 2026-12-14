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

interface Boundary {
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
	complete: CompleteFn;
	recordUsage: (usage: Usage, durationMs: number) => void;
}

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
}

/** One in-flight or ready document per conversation. Only a host boundary can adopt it. */
export class SynthesisWindow {
	private job?: Job;
	note = "idle";

	get busy() { return this.job !== undefined; }

	cancel(note = "idle") {
		this.job?.abort.abort();
		this.job = undefined;
		this.note = note;
	}

	boundary(b: Boundary, prepareOnly = false): Swap | undefined {
		const { config, model, entries, tokens } = b;
		const { softCeilingTokens, hardCeilingTokens } = effectiveWindowBounds(config, model.contextWindow);
		const target = `${model.provider}/${model.id}`;
		if (model.api === "pi-virtual") {
			this.cancel("select a physical model");
			return;
		}
		if (this.job && (target !== this.job.target || entries.length < this.job.count ||
			prefixHash(entries, this.job.count) !== this.job.hash)) this.cancel("snapshot changed");

		const hard = tokens >= hardCeilingTokens;
		if (this.job && !this.job.document && !hard) return;
		if (!prepareOnly && !this.job && tokens < softCeilingTokens) return;

		const size = measureWindow(entries, tokens, b.estimate);
		const limit = model.contextWindow || Infinity;
		const extra = estimateTextTokens(b.ephemeral ?? "");
		const useful = (cut: number, added: number) => {
			const projected = size.project(cut, added);
			if (cut <= size.firstConversation || projected >= size.unmodified || projected + extra >= limit) return;
			// A large durable anchor can keep the prompt above soft after a reset.
			// Batch small gains there rather than invalidating the cache on each reply.
			const margin = Math.min(hardCeilingTokens - softCeilingTokens, softCeilingTokens * 0.05);
			if (projected >= softCeilingTokens && size.unmodified - projected < margin && size.unmodified + extra < limit) return;
			return projected + extra;
		};
		const adopt = (cut: number, summary: string, fallback: boolean): Swap | undefined => {
			const estimated = useful(cut, b.replacementTokens(summary));
			if (estimated === undefined) return;
			this.cancel(`${fallback ? "burst fallback" : "swapped"} epoch ${b.ledger.epoch + 1}`);
			return { firstKeptId: entries[cut]?.id ?? null, summary, estimated };
		};

		// An emergency can replace the document, not move its cut past a
		// correction or tool exchange that arrived while the fork was running.
		const emergencyCut = hard ? this.job?.cut : undefined;
		if (this.job?.document && !prepareOnly) {
			const swap = adopt(this.job.cut, withReferences(this.job.document, b.ledger), false);
			if (swap) return swap;
			this.cancel("holding window (no useful cut)");
		}
		if (this.job && prepareOnly) return;

		const cut = emergencyCut ?? selectCut(entries, config.keepTail ? config.keepRecentBytes : 0, b.active);
		if (hard) {
			this.cancel("holding window (hard limit)");
			if (prepareOnly) return;
			const users = entries.slice(0, cut).filter(isExchangeStart)
				.map(e => blockText(e.messages.find(m => m.role === "user")?.content));
			return adopt(cut, emergencySummary(b.ledger, b.previous, users), true);
		}
		if (useful(cut, b.replacementTokens("") + 256) === undefined) {
			this.note = "holding window (too little history to replace)";
			return;
		}
		const prompt = synthesisPrompt();
		const maxTokens = Math.min(config.synthesisMaxTokens, model.maxTokens || Infinity);
		if (size.unmodified + estimateTextTokens(prompt) + maxTokens > limit) {
			this.note = "holding window (fork would exceed context)";
			return;
		}

		const job: Job = { abort: new AbortController(), count: entries.length, hash: prefixHash(entries), target, cut };
		this.job = job;
		this.note = `preparing via ${model.id}`;
		void this.run(job, b, prompt, maxTokens).catch(error => {
			if (this.job === job) this.cancel(`synthesis failed: ${error instanceof Error ? error.message : String(error)}`);
		});
	}

	private async run(job: Job, b: Boundary, prompt: string, maxTokens: number) {
		const started = Date.now();
		// Keep the tool declarations and session cache key, but isolate continuation state.
		// completeSimple is a single provider call, not an agent loop: no tools can run.
		const response = await b.complete(b.model, {
			messages: [...b.messages, { role: "user", content: prompt, timestamp: started }],
		}, {
			...b.options,
			...(b.thinkingLevel && b.thinkingLevel !== "off" ? { reasoning: b.thinkingLevel } : {}),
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
		if (response.stopReason !== "stop" || response.content.some(block => block.type === "toolCall")) {
			throw new Error(response.errorMessage || `incomplete document (${response.stopReason})`);
		}
		const document = blockText(response.content).trim();
		if (!document) throw new Error("empty document");
		job.document = document;
		this.note = `ready (${duration}ms, ${b.model.id})`;
	}
}
