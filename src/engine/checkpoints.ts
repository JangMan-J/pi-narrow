import type { AssistantMessage, Message, TextContent, ThinkingContent, ToolCall } from "@earendil-works/pi-ai";
import type { WindowEntry } from "./turns.ts";

export const CHECKPOINT_ENTRY = "pi-narrow.checkpoint";
export const CHECKPOINT_OPEN = "<narrow_checkpoint>";
export const CHECKPOINT_CLOSE = "</narrow_checkpoint>";

export const CHECKPOINT_SYSTEM_APPEND =
	"# Reasoning checkpoints (required on every assistant response)\nOn EVERY assistant turn (every tool-call turn and every reply to the user), output exactly 1-3 concise sentences summarizing your current reasoning, findings, decisions, or ruled-out paths enclosed in <narrow_checkpoint>...</narrow_checkpoint>. Emit the <narrow_checkpoint> block FIRST, before any tool call or visible prose. Never omit the block on any turn. It is captured as an internal reasoning note and stripped from user-facing prose, so do not refer to it outside the tag.";

export interface CheckpointData {
	/** Optional explicit target entry ID; when omitted (appended in message_end), binds to the immediately following assistant entry. */
	entryId?: string;
	epoch: number;
	summary: string;
}

export function splitCheckpointText(text: string): { rest: string; notes: string[] } {
	let kept = "";
	const notes: string[] = [];
	let cursor = text;
	while (true) {
		const open = cursor.indexOf(CHECKPOINT_OPEN);
		if (open < 0) break;
		kept += cursor.slice(0, open);
		const afterOpen = cursor.slice(open + CHECKPOINT_OPEN.length);
		const close = afterOpen.indexOf(CHECKPOINT_CLOSE);
		const note = (close < 0 ? afterOpen : afterOpen.slice(0, close)).trim();
		if (note) notes.push(note);
		cursor = close < 0 ? "" : afterOpen.slice(close + CHECKPOINT_CLOSE.length);
	}
	if (notes.length === 0) return { rest: text, notes };
	return { rest: (kept + cursor).replace(/^\s+/, ""), notes };
}

/** Strip in-flight <narrow_checkpoint> tags from assistant markdown while streaming; message_end renders ◇ Reasoning once above the turn. */
export function transformStreamingCheckpointMarkdown(markdown: string): string {
	if (!markdown.includes(CHECKPOINT_OPEN)) return markdown;
	return splitCheckpointText(markdown).rest;
}

/**
 * Extract and strip <narrow_checkpoint>...</narrow_checkpoint> from an assistant message's text blocks.
 * Native thinking blocks (and their signatures) and tool calls remain untouched.
 */
export function extractCheckpoint(
	message: AssistantMessage,
): { message: AssistantMessage; summary: string } | undefined {
	const notes: string[] = [];
	const nextContent: Array<TextContent | ThinkingContent | ToolCall> = [];
	const hasNonText = message.content.some(block => block.type !== "text");

	for (const block of message.content) {
		if (block.type !== "text" || !block.text.includes(CHECKPOINT_OPEN)) {
			nextContent.push(block);
			continue;
		}
		const { rest, notes: found } = splitCheckpointText(block.text);
		notes.push(...found);
		if (rest.trim().length > 0) {
			nextContent.push({ ...block, text: rest });
		}
	}

	if (notes.length === 0) return undefined;
	if (nextContent.length === 0 && !hasNonText) {
		nextContent.push({ type: "text", text: "" });
	}
	return {
		message: { ...message, content: nextContent },
		summary: notes.join("\n"),
	};
}

interface BranchLikeEntry {
	id?: string;
	type: string;
	customType?: string;
	data?: unknown;
	message?: { role?: string };
}

/**
 * Read checkpoint notes whose target assistant entry ID lies on the active branch.
 * Entries appended during message_end sit immediately before their assistant message entry on the branch;
 * entries carrying an explicit entryId are matched against active branch IDs.
 */
export function readBranchCheckpoints(
	branch: ReadonlyArray<BranchLikeEntry>,
	allEntries?: ReadonlyArray<BranchLikeEntry>,
): Map<string, string> {
	const activeIds = new Set<string>();
	for (const entry of branch) {
		if (typeof entry.id === "string") activeIds.add(entry.id);
	}
	const map = new Map<string, string>();
	let pendingSummary: string | undefined;
	for (const entry of branch) {
		if (entry.type === "custom" && entry.customType === CHECKPOINT_ENTRY && entry.data) {
			const data = entry.data as Partial<CheckpointData>;
			if (typeof data.summary === "string" && data.summary.trim()) {
				if (typeof data.entryId === "string") {
					if (activeIds.size === 0 || activeIds.has(data.entryId)) map.set(data.entryId, data.summary.trim());
				} else {
					pendingSummary = data.summary.trim();
				}
			}
			continue;
		}
		if (pendingSummary !== undefined && entry.type === "message" && entry.message?.role === "assistant" && typeof entry.id === "string") {
			map.set(entry.id, pendingSummary);
			pendingSummary = undefined;
		}
	}
	if (allEntries && allEntries.length > 0) {
		for (const entry of allEntries) {
			if (entry.type !== "custom" || entry.customType !== CHECKPOINT_ENTRY || !entry.data) continue;
			const data = entry.data as Partial<CheckpointData>;
			if (typeof data.entryId !== "string" || typeof data.summary !== "string" || !data.summary.trim()) continue;
			if (activeIds.size > 0 && !activeIds.has(data.entryId)) continue;
			if (!map.has(data.entryId)) map.set(data.entryId, data.summary.trim());
		}
	}
	return map;
}

/** Inject active-branch checkpoint notes into a copy of the synthesis fork's messages without mutating live messages. */
export function injectCheckpointsForFork(
	entries: readonly WindowEntry[],
	baseMessages: readonly Message[],
	checkpoints: ReadonlyMap<string, string>,
): readonly Message[] {
	if (checkpoints.size === 0) return baseMessages;
	let touched = false;
	const out: Message[] = [];
	for (const entry of entries) {
		const note = checkpoints.get(entry.id);
		if (!note) {
			out.push(...entry.messages);
			continue;
		}
		let attached = false;
		for (const m of entry.messages) {
			if (!attached && m.role === "assistant") {
				attached = true;
				touched = true;
				const noteBlock: TextContent = { type: "text", text: "<reasoning_checkpoint>" + note + "</reasoning_checkpoint>" };
				out.push({ ...m, content: [noteBlock, ...m.content] });
			} else {
				out.push(m);
			}
		}
	}
	return touched ? out : baseMessages;
}

export interface RetainedCheckpointContextEdit {
	type: "context_edit";
	targetId: string;
	replacement: { content: Array<TextContent | ToolCall> };
}

/**
 * At swap time, pre-compaction signed thinking blocks on retained turns are stripped by Pi's projection anyway;
 * re-insert matching active-branch checkpoint notes at those retained assistant positions via context_edit.
 */
export function buildRetainedCheckpointEdits(
	retainedEntries: readonly WindowEntry[],
	checkpoints: ReadonlyMap<string, string>,
): RetainedCheckpointContextEdit[] {
	if (checkpoints.size === 0) return [];
	const edits: RetainedCheckpointContextEdit[] = [];
	for (const entry of retainedEntries) {
		const note = checkpoints.get(entry.id);
		if (!note) continue;
		const assistant = entry.messages.find((m): m is AssistantMessage => m.role === "assistant");
		if (!assistant) continue;
		const keptBlocks = assistant.content.filter(
			(b): b is TextContent | ToolCall => b.type === "text" || b.type === "toolCall",
		);
		const tag = "<reasoning_checkpoint>" + note + "</reasoning_checkpoint>";
		if (keptBlocks.some(b => b.type === "text" && b.text.includes(tag))) continue;
		edits.push({
			type: "context_edit",
			targetId: entry.id,
			replacement: {
				content: [{ type: "text", text: tag }, ...keptBlocks],
			},
		});
	}
	return edits;
}
