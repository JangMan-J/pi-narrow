import { createHash } from "node:crypto";
import type { Message } from "@earendil-works/pi-ai";
import { estimateTextTokens } from "./ledger.ts";

/** The contribution after context edits, not the raw session record. */
export interface WindowEntry {
	id: string;
	messages: readonly Message[];
	/** A prior compaction/reset participates in the fork but cannot enter the overlap. */
	head?: boolean;
}

export function blockText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.filter(b => b.type === "text").map(b => b.text).join("\n");
}

/** Measure replayable payload, excluding provider signatures, usage and tool details. */
export function replayBytes(m: Message): number {
	if (m.role === "system") return 0;
	if (typeof m.content === "string") return Buffer.byteLength(m.content);
	let bytes = m.role === "toolResult" ? Buffer.byteLength(m.toolCallId + m.toolName) : 0;
	for (const block of m.content) {
		switch (block.type) {
			case "text": bytes += Buffer.byteLength(block.text); break;
			case "image": bytes += Buffer.byteLength(block.data); break;
			case "toolCall":
				bytes += Buffer.byteLength(block.id + block.name + JSON.stringify(block.arguments));
				break;
		}
	}
	return bytes;
}

export function isExchangeStart(entry: WindowEntry): boolean {
	return !entry.head && entry.messages.find(m => m.role !== "system")?.role === "user";
}

export function isToolBatchStart(entry: WindowEntry): boolean {
	if (entry.head) return false;
	const first = entry.messages.find(m => m.role !== "system");
	return first?.role === "assistant" && first.content.some(block => block.type === "toolCall");
}

/** Legal retained boundary start after a compaction summary: a user prompt or a completed assistant tool batch. */
export function isCutBoundaryStart(entry: WindowEntry): boolean {
	return isExchangeStart(entry) || isToolBatchStart(entry);
}

/**
 * Index into the snapshot, including its end (no overlap). That same index in
 * an extended projection is the first uncovered entry, even with overlap off.
 * Completed tool batches and user turns are both legal cuts; toolCall/toolResult
 * pairs (including intervening steers) are never split.
 */
export function selectCut(
	entries: readonly WindowEntry[],
	budgetTokens: number,
	_active = false,
	estimate: (message: Message) => number = (m) => (m.role === "system" ? 0 : estimateTextTokens(blockText(m.content))),
): number {
	let cut = entries.length;
	let remaining = budgetTokens;
	let sawAssistant = false;
	const results = new Set<string>();
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i]!;
		if (entry.head) break;
		// A steer can appear after a call but before its result. It is not a safe cut.
		for (let j = entry.messages.length - 1; j >= 0; j--) {
			const message = entry.messages[j]!;
			if (message.role !== "system") remaining -= estimate(message);
			if (message.role === "toolResult") results.add(message.toolCallId);
			if (message.role === "assistant") {
				sawAssistant = true;
				for (const block of message.content) if (block.type === "toolCall") results.delete(block.id);
			}
		}
		if (results.size === 0 && isCutBoundaryStart(entry)) {
			// Never drop a trailing user prompt or steer that no assistant turn has answered yet.
			if (remaining >= 0 || !sawAssistant) cut = i;
			if (remaining < 0 && sawAssistant) break;
		}
	}
	return cut;
}

/** Entry ids alone miss a context edit that replaces content at the original id. */
export function prefixHash(entries: readonly WindowEntry[], count = entries.length): string {
	const hash = createHash("sha256");
	for (const entry of entries.slice(0, count)) {
		hash.update(JSON.stringify([entry.id, entry.head, entry.messages.map(m => {
			if (m.role === "system") return m;
			if (m.role === "toolResult") return [m.role, m.toolCallId, m.toolName, m.isError, m.content];
			return [m.role, m.content];
		})]));
	}
	return hash.digest("hex");
}
