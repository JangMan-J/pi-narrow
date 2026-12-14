import type { Message } from "@earendil-works/pi-ai";
import type { WindowEntry } from "./turns.ts";

/**
 * Context-use math for an in-place swap on the SAME model, so one tokenizer: the provider-reported
 * prompt size of the last response is the ground truth, and only the dropped slice is estimated.
 */

export interface SwapProjectionInput {
	/** Prompt tokens the provider reported for the last response (input + cacheRead + cacheWrite). */
	reportedTokens: number;
	/** Local estimate over the same messages the report covered (system + history, excluding the newest turn). */
	estimatedPrompt: number;
	/** Local estimate of the messages the swap will drop (never system messages). */
	estimatedDropped: number;
	/** Local estimate of messages after the reported prompt that the swap keeps (the newest assistant turn and tool results). */
	estimatedTrailing: number;
	/** Local estimate of the new compaction summary (document and references). */
	summaryTokens: number;
	/** Local estimate of messages the swap re-emits that the dropped slice also contained (pi-durable's anchorUser0). */
	estimatedAdded?: number;
}

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));

/** reported / estimated for this model; 1 when there is nothing to compare. Clamped so one odd turn cannot skew it. */
export function calibrationRatio(reportedTokens: number, estimatedPrompt: number): number {
	if (reportedTokens <= 0 || estimatedPrompt <= 0) return 1;
	return clamp(reportedTokens / estimatedPrompt, 0.5, 2);
}

/** Predicted prompt size of the first request after the swap. */
export function projectSwapTokens(i: SwapProjectionInput): number {
	const ratio = calibrationRatio(i.reportedTokens, i.estimatedPrompt);
	const projected =
		i.reportedTokens - ratio * i.estimatedDropped + ratio * i.estimatedTrailing + ratio * (i.estimatedAdded ?? 0) + i.summaryTokens * ratio;
	return Math.max(0, Math.round(projected));
}

export interface SwapProbe {
	epoch: number;
	/** What projectSwapTokens predicted when the swap was committed. */
	estimated: number;
	/** Provider-reported prompt size of the first response after the swap, once it lands. */
	actual?: number;
}

/** Signed error of the prediction in percent (positive: we over-estimated). */
export function swapErrorPct(p: SwapProbe): number | undefined {
	if (p.actual === undefined || p.actual <= 0) return undefined;
	return Math.round(((p.estimated - p.actual) / p.actual) * 100);
}

/** Compare the same upcoming request with and without a swap, including unreported messages. */
export function measureWindow(
	entries: readonly WindowEntry[],
	reportedTokens: number,
	estimate: (message: Message) => number,
) {
	const lastReply = entries.findLastIndex(e => e.messages.some(m => m.role === "assistant"));
	const split = lastReply < 0 ? entries.length : lastReply;
	let estimatedPrompt = 0;
	let trailing = 0;
	const dropped = [0];
	let firstConversation = entries.length;
	for (const [i, entry] of entries.entries()) {
		let removable = 0;
		for (const m of entry.messages) {
			const tokens = estimate(m);
			if (i < split) estimatedPrompt += tokens;
			else trailing += tokens;
			if (m.role === "system") continue;
			removable += tokens;
			if (!entry.head) firstConversation = Math.min(firstConversation, i);
		}
		dropped.push(dropped[i]! + removable);
	}
	const base = { reportedTokens: reportedTokens || estimatedPrompt, estimatedPrompt };
	const project = (cut: number, added: number) => projectSwapTokens({
		...base, estimatedDropped: dropped[cut]!, estimatedTrailing: trailing, summaryTokens: added,
	});
	return { firstConversation, project, unmodified: project(0, 0), trailing };
}
