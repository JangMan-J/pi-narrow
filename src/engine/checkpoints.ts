import type { AssistantMessage, Message, TextContent, ThinkingContent, ToolCall } from "@earendil-works/pi-ai";
import type { WindowEntry } from "./turns.ts";

export const CHECKPOINT_ENTRY = "pi-narrow.checkpoint";
export const CHECKPOINT_OPEN = "<narrow_checkpoint>";
export const CHECKPOINT_CLOSE = "</narrow_checkpoint>";

export const CHECKPOINT_SYSTEM_APPEND =
	"On each assistant turn (both tool-call turns and replies), start your response with <narrow_checkpoint>1-3 concise sentences summarizing your reasoning, key findings, decisions, or ruled-out paths for this step</narrow_checkpoint> before any tool call or visible text. It is captured as an internal reasoning note and stripped from user-facing prose, so do not refer to it outside the tag.";

export interface CheckpointData {
	entryId: string;
	epoch: number;
	summary: string;
}

function splitCheckpointText(text: string): { rest: string; notes: string[] } {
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

/**
 * Read checkpoint notes whose target assistant entry ID lies on the active branch.
 * Scanning all session entries filtered by active branch IDs preserves a turn's note
 * even when the user branches directly at that assistant node in /tree.
 */
export function readBranchCheckpoints(
	branch: ReadonlyArray<{ id?: string; type: string; customType?: string; data?: unknown }>,
	allEntries?: ReadonlyArray<{ id?: string; type: string; customType?: string; data?: unknown }>,
): Map<string, string> {
	const activeIds = new Set<string>();
	for (const entry of branch) {
		if (typeof entry.id === "string") activeIds.add(entry.id);
	}
	const source = allEntries && allEntries.length > 0 ? allEntries : branch;
	const map = new Map<string, string>();
	for (const entry of source) {
		if (entry.type !== "custom" || entry.customType !== CHECKPOINT_ENTRY || !entry.data) continue;
		const data = entry.data as Partial<CheckpointData>;
		if (typeof data.entryId !== "string" || typeof data.summary !== "string" || !data.summary.trim()) continue;
		if (activeIds.size > 0 && !activeIds.has(data.entryId)) continue;
		map.set(data.entryId, data.summary.trim());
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
