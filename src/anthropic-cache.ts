const MAX_BREAKPOINTS = 4;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Add a breakpoint at the end of durable's retained first user, alongside the provider's moving conversation breakpoint. */
export function markFirstUserCacheBreakpoint(payload: unknown): unknown {
	if (!isRecord(payload) || !Array.isArray(payload.messages)) return payload;
	const messages = payload.messages as readonly unknown[];
	const index = messages.findIndex((message) => isRecord(message) && message.role === "user");
	const first = messages[index];
	if (!isRecord(first)) return payload;
	const content = typeof first.content === "string" ? [{ type: "text", text: first.content }] : first.content;
	// A wire user turn can also contain tool results. Pin the full, ordinary user input.
	if (!Array.isArray(content) || !content.every((block) =>
		isRecord(block) && (block.type === "text" || block.type === "image" || block.type === "document")
	)) return payload;
	const end = content.at(-1);
	if (!end || end.cache_control != null || (end.type === "text" && (typeof end.text !== "string" || !end.text.length))) return payload;

	// Count top-level breakpoint positions. Nested tool schemas and document data can have arbitrary keys.
	let count = payload.cache_control == null ? 0 : 1; // reserve the automatic breakpoint when present
	for (const blocks of [payload.tools, payload.system]) {
		if (Array.isArray(blocks)) count += blocks.filter((block) => isRecord(block) && block.cache_control != null).length;
	}
	let nextControl: unknown;
	for (const [i, message] of messages.entries()) {
		if (!isRecord(message) || !Array.isArray(message.content)) continue;
		for (const block of message.content) {
			if (!isRecord(block) || block.cache_control == null) continue;
			if (++count >= MAX_BREAKPOINTS) return payload;
			if (i > index && nextControl === undefined) nextControl = block.cache_control;
		}
	}
	// Duplicating the next marker's TTL preserves the relative order of long and short TTLs.
	if (!isRecord(nextControl) || nextControl.type !== "ephemeral") return payload;
	if (nextControl.ttl !== undefined && nextControl.ttl !== "1h" && nextControl.ttl !== "5m") return payload;
	const updated = messages.slice();
	updated[index] = { ...first, content: [...content.slice(0, -1), { ...end, cache_control: nextControl }] };
	return { ...payload, messages: updated };
}
