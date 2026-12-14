import { createHash } from "node:crypto";
import type { Message } from "@earendil-works/pi-ai";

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

/**
 * Index into the snapshot, including its end (no overlap). That same index in
 * an extended projection is the first uncovered entry, even with overlap off.
 */
export function selectCut(entries: readonly WindowEntry[], budget: number, active: boolean): number {
	let cut = entries.length;
	let remaining = budget;
	const results = new Set<string>();
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i]!;
		if (entry.head) break;
		// A steer can appear after a call but before its result. It isn't a safe cut.
		for (let j = entry.messages.length - 1; j >= 0; j--) {
			const message = entry.messages[j]!;
			remaining -= replayBytes(message);
			if (message.role === "toolResult") results.add(message.toolCallId);
			if (message.role === "assistant") {
				for (const block of message.content) if (block.type === "toolCall") results.delete(block.id);
			}
		}
		if (results.size === 0 && isExchangeStart(entry)) {
			if (remaining >= 0 || (active && cut === entries.length)) cut = i;
			if (remaining < 0) break;
		}
	}
	// A continuation without an identifiable opening has no safe active cut.
	return active && cut === entries.length ? 0 : cut;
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
