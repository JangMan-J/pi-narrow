import { estimateTextTokens, type RawTurn } from "./ledger.ts";

/** Text of a message `content`: a string, or the text blocks of a block array. Everything else is ignored. */
export function blockText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const out: string[] = [];
	for (const b of content as Array<Record<string, unknown>>) {
		if (b.type === "text" && typeof b.text === "string") out.push(b.text);
	}
	return out.join("\n");
}

type AnyMessage = { role?: string; content?: unknown };

function defaultEstimate(m: unknown): number {
	const msg = m as AnyMessage;
	const text = blockText(msg.content);
	const blocks = Array.isArray(msg.content) ? (msg.content as Array<Record<string, unknown>>) : [];
	const extra = blocks.filter((b) => b.type === "toolCall" || b.type === "thinking").reduce((n, b) => n + JSON.stringify(b).length, 0);
	return estimateTextTokens(text) + Math.ceil(extra / 4);
}

/**
 * One RawTurn for the model messages one history entry contributes. Only a user message is a safe place to cut;
 * tool results carry no prose and an assistant turn lists its tool calls as tiny markers.
 */
export function turnFromMessages(id: string, messages: readonly unknown[], estimate: (m: unknown) => number = defaultEstimate): RawTurn {
	const first = (messages[0] ?? {}) as AnyMessage;
	const estimatedTokens = messages.reduce<number>((n, m) => n + estimate(m), 0);
	if (first.role === "user") {
		return { id, role: "user", text: blockText(first.content), estimatedTokens, safeCutPoint: true };
	}
	if (first.role === "assistant") {
		const blocks = Array.isArray(first.content) ? (first.content as Array<Record<string, unknown>>) : [];
		const toolCalls = blocks
			.filter((b) => b.type === "toolCall")
			.map((b) => {
				const args = (b.arguments ?? {}) as Record<string, unknown>;
				const label = typeof args.path === "string" ? args.path : undefined;
				return { name: String(b.name), ...(label ? { label } : {}) };
			});
		return { id, role: "assistant", text: blockText(blocks), toolCalls, estimatedTokens, safeCutPoint: false };
	}
	if (first.role === "toolResult") return { id, role: "toolResult", text: "", estimatedTokens, safeCutPoint: false };
	return { id, role: "other", text: "", estimatedTokens: 0, safeCutPoint: false };
}
