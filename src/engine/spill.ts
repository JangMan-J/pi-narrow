import { type NarrowConfig, spillThresholdForTool } from "./config.ts";
import { buildMechanicalPreview } from "./preview.ts";
import type { EphemeralSliceStage } from "./staging.ts";
import type { ArtifactMeta, NarrowArtifactStore } from "./store.ts";

/** Tools whose output is already a bounded slice of a spilled artifact. */
export const SPILL_EXEMPT_TOOLS: ReadonlySet<string> = new Set(["recall"]);

export function isReadToolName(name: string): boolean {
	const lower = name.toLowerCase();
	return lower === "read" || lower.endsWith("jing_read") || lower.endsWith("_read_file");
}

export interface SpillInput {
	toolName: string;
	input?: Record<string, unknown>;
	rawText: string;
	isError: boolean;
	cwd?: string;
	config: NarrowConfig;
	/** Called only once an output is over its threshold, so the database opens on the first real spill. */
	store: () => NarrowArtifactStore;
	stage: EphemeralSliceStage;
	model?: { api: string; reasoning?: boolean };
	/** Refs cited by the active branch; never pruned by retention. */
	protect?: ReadonlySet<string>;
}

const PREFIX_BOUND_REASONING_APIS: ReadonlySet<string> = new Set([
	"openai-responses",
	"openai-codex-responses",
	"azure-openai-responses",
]);

/**
 * OpenAI Responses binds encrypted reasoning items to the exact preceding input prefix:
 * expiring or moving ModelRoute.ephemeralTail causes prefix_mismatch drops on subsequent turns.
 */
export function supportsEphemeralStaging(model: { api: string; reasoning?: boolean } | undefined): boolean {
	if (!model) return true;
	return !(model.reasoning && PREFIX_BOUND_REASONING_APIS.has(model.api));
}

export interface SpillOutput {
	/** What replaces the output in history. */
	previewText: string;
	meta: ArtifactMeta;
	/** The full text rides ModelRoute.ephemeralTail for the next turns. */
	staged: boolean;
}

/**
 * Pre-commit spill, shared by the stock-pi and pi-durable entries: over the per-tool threshold the full output goes to
 * the content-addressed store and a short mechanical preview (plus ref) replaces it. An un-edited read is staged so
 * the model can edit from the exact text next turn without a recall round-trip.
 */
export function spillToolOutput(i: SpillInput): SpillOutput | undefined {
	if (!i.config.spillEnabled || SPILL_EXEMPT_TOOLS.has(i.toolName) || i.rawText.length === 0) return undefined;
	if (Buffer.byteLength(i.rawText, "utf8") <= spillThresholdForTool(i.toolName, i.config)) return undefined;

	const path = typeof i.input?.path === "string" ? i.input.path : undefined;
	const isRead = isReadToolName(i.toolName);
	const meta = i.store().put(i.rawText, {
		toolName: i.toolName,
		...(isRead && path ? { sourcePath: path, ...(i.cwd ? { cwd: i.cwd } : {}) } : {}),
	});
	const canStage = supportsEphemeralStaging(i.model);
	const staged =
		isRead && !i.isError && canStage && path
			? i.stage.stage({ path, ...(i.cwd ? { cwd: i.cwd } : {}), ref: meta.ref, text: i.rawText })
			: false;
	i.store().prune(i.config.spillRetentionBytes, i.protect);
	const previewText = buildMechanicalPreview({
		toolName: i.toolName,
		rawText: i.rawText,
		meta,
		isError: i.isError,
		stagedInEphemeralTail: staged,
	});
	return { previewText, meta, staged };
}
