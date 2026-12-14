/** Pi extension: route to the selected physical model, spill tools and compact at turn boundaries. */
import { existsSync, readFileSync } from "node:fs";
import type { Api, AssistantMessage, Message, Model, ThinkingContent } from "@earendil-works/pi-ai";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ProjectedSessionEntry, SessionBoundaryDraft } from "@earendil-works/pi-coding-agent";
import { convertToLlm, estimateTokens } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { ACTIVITY, activityOf, adoption, readActivity, renderActivity, renderCheckpoint, savings, type Activity, type WindowProbe } from "./src/tui/activity.ts";
import { NarrowStatus } from "./src/tui/status.ts";
import {
	openWindowInspector,
	type WindowConfigPatch,
	type WindowInspectorData,
	type WindowTab,
} from "./src/tui/window-inspector.ts";
import {
	blockText,
	buildRetainedCheckpointEdits,
	CHECKPOINT_ENTRY,
	CHECKPOINT_GUIDELINE,
	CHECKPOINT_GUIDELINE_PREFIX,
	closeDealer,
	createEmptyLedger,
	defaultArtifactsDbPath,
	defaultConfigPath,
	defaultModelsStorePath,
	EphemeralSliceStage,
	effectiveWindowBounds,
	extractCheckpoint,
	formatBytes,
	formatTokens,
	injectCheckpointsForFork,
	loadConfig,
	type MechanicalLedger,
	NarrowArtifactStore,
	type NarrowConfig,
	parseTokenCount,
	readBranchCheckpoints,
	recordToolResult,
	saveConfig,
	spillToolOutput,
	supportsEphemeralStaging,
	type Swap,
	swapErrorPct,
	SynthesisWindow,
	transformStreamingCheckpointMarkdown,
	type WindowEntry,
} from "./src/engine/index.ts";

const VIRTUAL_PROVIDER = "narrow";
const VIRTUAL_ID = "active";
const VIRTUAL_API = "pi-virtual";
const LEDGER_ENTRY = "pi-narrow.ledger";

function storedCaps(target: { provider: string; id: string } | undefined) {
	if (!target) return undefined;
	try {
		const store = JSON.parse(readFileSync(defaultModelsStorePath(), "utf8")) as Record<string, { models?: Array<Record<string, any>> }>;
		return store[target.provider]?.models?.find((m) => m.id === target.id);
	} catch {
		return undefined;
	}
}

export default function piNarrow(pi: ExtensionAPI) {
	const configPath = defaultConfigPath();
	let config: NarrowConfig = loadConfig(configPath);
	let ledger: MechanicalLedger = createEmptyLedger();
	const stage = new EphemeralSliceStage({ maxTotalBytes: config.maxStageBytes, ttlTurns: config.sliceTtlTurns });
	let store: NarrowArtifactStore | undefined;
	const footer = new NarrowStatus();
	let refreshInspector: (() => void) | undefined;
	let latestCtx: ExtensionContext | undefined;
	let lastTokens = 0;
	let completedToolsInTurn = 0;
	let pendingCheckpointSummary: string | undefined;

	pi.registerEntryRenderer(ACTIVITY, renderActivity);
	pi.registerEntryRenderer(CHECKPOINT_ENTRY, renderCheckpoint);
	pi.registerMarkdownTransformer?.(
		(markdown) => (config.enabled && config.checkpoints ? transformStreamingCheckpointMarkdown(markdown) : markdown),
		{ messageTypes: ["assistant"] },
	);
	const appendSafe = (customType: string, data: unknown) => {
		try {
			pi.appendEntry(customType, data);
		} catch {
			// A failed notice should not invalidate a usable document.
		}
	};
	const record = (event: Activity) => appendSafe(ACTIVITY, event);

	let swapProbe: WindowProbe | undefined;
	let registeredFingerprint: string | undefined;

	const openStore = () => (store ??= new NarrowArtifactStore(defaultArtifactsDbPath()));
	const existingStore = (): NarrowArtifactStore | undefined => {
		if (store) return store;
		if (existsSync(defaultArtifactsDbPath())) return openStore();
		return undefined;
	};
	const isNarrowSelected = (ctx: ExtensionContext) => ctx.model?.provider === VIRTUAL_PROVIDER && ctx.model.id === VIRTUAL_ID;

	const resolveTarget = (ctx: ExtensionContext): Model<Api> | undefined => {
		const t = config.lastTarget;
		const model = t && ctx.modelRegistry.find(t.provider, t.id);
		return model?.api === VIRTUAL_API ? undefined : model;
	};

	const canStageSlices = (target: Model<Api> | undefined) => supportsEphemeralStaging(target);
	// The live selected physical model when not routed; otherwise the wrapped target. Menus read this, not lastTarget.
	const liveTarget = (ctx: ExtensionContext): Model<Api> | undefined => {
		const m = ctx.model;
		if (m && m.api !== VIRTUAL_API) return m as Model<Api>;
		return resolveTarget(ctx);
	};
	const bounds = (ctx: ExtensionContext) => effectiveWindowBounds(config, liveTarget(ctx)?.contextWindow);

	const synthesis = new SynthesisWindow(event => {
		footer.setPhase(event.kind);
		record(event);
		if (event.kind === "ready" || event.kind === "failed") refreshInspector?.();
		if (event.kind === "ready" && latestCtx) tryIdleAdoption(latestCtx);
	});
	const cancelSynthesis = (reason: string) => synthesis.cancel(synthesis.busy ? reason : undefined);

	const monitor = (ctx: ExtensionContext, tokens?: number, selected = isNarrowSelected(ctx)) => {
		if (!ctx.hasUI || !config.enabled || !config.lastTarget) return footer.close();
		const target = resolveTarget(ctx);
		if (!selected || !target) return footer.update(ctx.ui, "", "paused");
		const { softCeilingTokens, hardCeilingTokens } = effectiveWindowBounds(config, target.contextWindow);
		const pending = swapProbe && swapProbe.actual === undefined ? swapProbe : undefined;
		const current = tokens ?? ctx.getContextUsage()?.tokens;
		const now = pending ? "~" + formatTokens(pending.estimated) : current != null ? formatTokens(current) : "?";
		const caps = now + "/" + formatTokens(softCeilingTokens) + "/" + formatTokens(hardCeilingTokens);
		if (synthesis.busy || (!pending && footer.holding && tokens !== undefined && tokens >= softCeilingTokens)) {
			return footer.update(ctx.ui, caps);
		}
		footer.update(ctx.ui, caps, pending?.fallback ? "fallback" : ledger.epoch ? `epoch ${ledger.epoch}` : "monitoring");
	};

	// ── virtual model registration ───────────────────────────────────────────
	const register = (target: Model<Api> | undefined, cached?: Record<string, any>) => {
		const modelForLevels = target ?? (cached?.id ? (cached as Model<Api>) : undefined);
		const levels = modelForLevels ? getSupportedThinkingLevels(modelForLevels) : (["off"] as const);
		const contextWindow = target?.contextWindow ?? cached?.contextWindow ?? 0;
		const maxTokens = target?.maxTokens ?? cached?.maxTokens ?? 0;
		const input = target?.input ?? cached?.input ?? ["text", "image"];
		const fp = JSON.stringify([config.lastTarget, levels, contextWindow, maxTokens, input]);
		if (fp === registeredFingerprint) return;
		registeredFingerprint = fp;
		pi.registerVirtualModel({
			provider: VIRTUAL_PROVIDER,
			id: VIRTUAL_ID,
			name: config.lastTarget ? "Narrow • " + config.lastTarget.id : "Narrow (active)",
			thinkingLevels: [...levels],
			contextWindow,
			maxTokens,
			input,
			route(req, ctx) {
				latestCtx = ctx;
				const physical = resolveTarget(ctx);
				if (!physical) throw new Error("pi-narrow: no target model. Select a model, then run /narrow on.");
				const conversational = req.purpose === "prompt" || req.purpose === "continuation" || req.purpose === "retry" || req.purpose === "subagent";
				const tail = conversational && canStageSlices(physical) ? stage.render() : undefined;
				return {
					model: physical,
					thinkingLevel: req.thinkingLevel,
					...(tail ? { ephemeralTail: tail } : {}),
				};
			},
		});
	};

	// Off means no extension: the virtual model is only registered while enabled.
	if (config.enabled && config.lastTarget) register(undefined, storedCaps(config.lastTarget));

	const unregister = () => {
		if (registeredFingerprint === undefined) return;
		registeredFingerprint = undefined;
		pi.unregisterVirtualModel(VIRTUAL_PROVIDER, VIRTUAL_ID);
	};

	// ── persistence ──────────────────────────────────────────────────────────
	let restoredLedgerJson = JSON.stringify(createEmptyLedger());
	const persistLedger = () => {
		const json = JSON.stringify(ledger);
		if (json === restoredLedgerJson) return;
		restoredLedgerJson = json;
		appendSafe(LEDGER_ENTRY, ledger);
	};
	const restoreLedger = (ctx: ExtensionContext) => {
		ledger = createEmptyLedger();
		swapProbe = undefined;
		lastTokens = 0;
		for (const e of ctx.sessionManager.getBranch()) {
			if (e.type === "compaction") swapProbe = undefined;
			const event = activityOf(e);
			if (event?.kind === "adopted" || event?.kind === "measured") swapProbe = event.probe;
			if (e.type === "custom" && e.customType === LEDGER_ENTRY && e.data) ledger = e.data as MechanicalLedger;
		}
		restoredLedgerJson = JSON.stringify(ledger);
	};

	pi.on("session_start", async (_e, ctx) => {
		latestCtx = ctx;
		completedToolsInTurn = 0;
		pendingCheckpointSummary = undefined;
		config = loadConfig(configPath);
		stage.configure({ maxTotalBytes: config.maxStageBytes, ttlTurns: config.sliceTtlTurns });
		stage.clear();
		cancelSynthesis("session changed");
		restoreLedger(ctx);
		const target = resolveTarget(ctx);
		if (config.enabled) {
			if (target) register(target);
			const branch = ctx.sessionManager.getBranch?.() ?? [];
			const hasConversation = branch.some((e) => e.type === "message");
			if (
				!isNarrowSelected(ctx) &&
				config.lastTarget &&
				!hasConversation &&
				ctx.model?.provider === config.lastTarget.provider &&
				ctx.model?.id === config.lastTarget.id
			) {
				const vm = ctx.modelRegistry.find(VIRTUAL_PROVIDER, VIRTUAL_ID);
				if (vm) await pi.setModel(vm);
			}
			if (ctx.hasUI && config.lastTarget && hasConversation && !isNarrowSelected(ctx)) {
				ctx.ui.notify("Narrow inactive — another model is selected. /window on activates Narrow.", "warning");
			}
		} else {
			unregister();
		}
		monitor(ctx);
	});
	pi.on("session_shutdown", async event => {
		cancelSynthesis("session " + event.reason);
		footer.close();
		persistLedger();
		store?.close();
		store = undefined;
	});
	pi.on("session_tree", (_e, ctx) => {
		latestCtx = ctx;
		completedToolsInTurn = 0;
		pendingCheckpointSummary = undefined;
		cancelSynthesis("branch changed");
		stage.clear();
		restoreLedger(ctx);
		monitor(ctx);
	});
	pi.on("session_compact", (_event, ctx) => {
		latestCtx = ctx;
		cancelSynthesis("another compaction changed the window");
		stage.clear();
		swapProbe = undefined;
		lastTokens = 0;
		monitor(ctx);
	});
	pi.on("model_select", (event, ctx) => {
		latestCtx = ctx;
		const selected = event.model.provider === VIRTUAL_PROVIDER && event.model.id === VIRTUAL_ID;
		if (!selected) {
			cancelSynthesis("model changed");
			stage.clear();
			if (config.enabled && event.previousModel?.provider === VIRTUAL_PROVIDER) {
				record({ kind: "inactive", reason: event.model.provider + "/" + event.model.id + " selected instead of Narrow" });
			}
		}
		monitor(ctx, undefined, selected);
	});

	pi.on("before_agent_start", (event, ctx) => {
		latestCtx = ctx;
		const guidelines = event.systemPromptOptions?.promptGuidelines;
		if (!Array.isArray(guidelines)) return;
		for (let i = guidelines.length - 1; i >= 0; i--) {
			if (guidelines[i]?.startsWith(CHECKPOINT_GUIDELINE_PREFIX)) guidelines.splice(i, 1);
		}
		if (config.enabled && config.checkpoints && isNarrowSelected(ctx)) {
			guidelines.push(CHECKPOINT_GUIDELINE);
		}
	});

	pi.on("turn_start", (_event, ctx) => {
		latestCtx = ctx;
		completedToolsInTurn = 0;
		pendingCheckpointSummary = undefined;
	});

	// Yield an active multi-call batch or codemode loop once >=1 call finished and a synthesis is ready to swap.
	pi.on("tool_call", (event, ctx) => {
		latestCtx = ctx;
		if (!config.enabled || !isNarrowSelected(ctx) || !synthesis.ready || completedToolsInTurn <= 0) return;
		const input = (event.input ?? {}) as Record<string, unknown>;
		const argHint =
			typeof input.path === "string"
				? input.path
				: typeof input.command === "string"
					? input.command.split("\n")[0]?.slice(0, 60)
					: undefined;
		const label = argHint ? event.toolName + "(" + argHint + ")" : event.toolName;
		return {
			block: true,
			yield: true,
			reason: "Narrow context window synthesis is ready to swap. Yielded batch before " + label + "; resume from " + event.toolName + " on the next turn.",
		};
	});

	// Consume staged slices and extract off-wire reasoning checkpoints on a finished assistant reply.
	// Appending CHECKPOINT_ENTRY here (before message_end finishes) splices ◇ Reasoning above the
	// assistant reply and its tool calls in InteractiveMode before tools start executing.
	pi.on("message_end", (event, ctx) => {
		latestCtx = ctx;
		if (!config.enabled || !isNarrowSelected(ctx) || event.message.role !== "assistant") return;
		const assistant = event.message as AssistantMessage;
		const ok = assistant.stopReason !== "error" && assistant.stopReason !== "aborted";
		if (ok) stage.advanceTurn();
		if (!config.checkpoints || !ok) return;
		const extracted = extractCheckpoint(assistant);
		let summary = extracted?.summary;
		if (!summary) {
			// Models that ignore the tag instruction still produce native reasoning; capture it so a note always lands.
			const native = assistant.content
				.filter((b): b is ThinkingContent => b.type === "thinking" && !b.redacted)
				.map(b => b.thinking.trim())
				.filter(Boolean)
				.join("\n");
			if (native) summary = native.slice(0, 600);
		}
		if (!summary) return;
		pendingCheckpointSummary = summary;
		appendSafe(CHECKPOINT_ENTRY, { epoch: ledger.epoch, summary });
		return extracted ? { message: extracted.message } : undefined;
	});

	// ── spill + stage + ledger (tool_result runs before the result enters history) ──
	pi.on("tool_result", async (event, ctx) => {
		latestCtx = ctx;
		const name = event.toolName;
		const raw = blockText(event.content);
		const input = event.input as Record<string, unknown>;
		const path = typeof input.path === "string" ? input.path : undefined;

		if ((name === "edit" || name === "write") && !event.isError && path) stage.evict(path, ctx.cwd);

		if (!isNarrowSelected(ctx) || !config.enabled) return undefined;
		completedToolsInTurn += 1;
		const target = resolveTarget(ctx);

		const spill = spillToolOutput({
			toolName: name,
			input,
			rawText: raw,
			isError: event.isError,
			cwd: ctx.cwd,
			config,
			store: openStore,
			stage,
			...(target ? { model: target } : {}),
			protect: citedRefs(ctx),
		});
		const spilled = spill?.meta;
		let result: { content: Array<{ type: "text"; text: string }>; details: unknown } | undefined;
		if (spill) {
			const prior = event.details && typeof event.details === "object" ? (event.details as Record<string, unknown>) : {};
			result = {
				content: [{ type: "text", text: spill.previewText }],
				details: { ...prior, narrow: { ref: spill.meta.ref, bytes: spill.meta.byteLen, lines: spill.meta.lineCount } },
			};
		}

		ledger = recordToolResult(ledger, name, input, {
			isError: event.isError,
			...(spilled ? { spilled } : {}),
			...(event.isError ? { errorText: raw } : {}),
		});
		return result;
	});

	// Always declared while the extension is loaded: changing the tool set mid-session rewrites the request's
	// tool list and invalidates the prompt cache, so on/off must never touch it.
	pi.registerTool({
		name: "recall",
		label: "Recall",
		description:
			"Read lines or search inside a spilled tool output by its ref (shown as ref:<hash>). Use startLine/endLine for a range or query for matching lines with context.",
		promptSnippet: "recall(ref, startLine?, endLine?, query?) - read part of a spilled tool output",
		parameters: Type.Object({
			ref: Type.String({ description: "Artifact ref, with or without the ref: prefix" }),
			startLine: Type.Optional(Type.Integer({ minimum: 1 })),
			endLine: Type.Optional(Type.Integer({ minimum: 1 })),
			query: Type.Optional(Type.String({ description: "Return lines matching this text, with context" })),
			contextLines: Type.Optional(Type.Integer({ minimum: 0, maximum: 30 })),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const r = openStore().recall({ ...params, cwd: ctx.cwd });
			return { content: [{ type: "text", text: r.text }], details: { ref: params.ref, found: r.found, stale: r.staleSource !== undefined } };
		},
	});

	// ── sliding window ───────────────────────────────────────────────────────
	const projectEntries = (projected: ProjectedSessionEntry[]): WindowEntry[] =>
		projected.map(({ sourceEntry, messages }) => ({
			id: sourceEntry.id,
			head: sourceEntry.type === "compaction",
			messages: convertToLlm(messages),
		})).filter(e => e.messages.length > 0);

	/** Refs cited anywhere on the active branch; retention never prunes these. */
	const citedRefs = (ctx: ExtensionContext): Set<string> => {
		const refs = new Set<string>();
		for (const entry of ctx.sessionManager.getBranch?.() ?? []) {
			const texts: string[] = [];
			if (entry.type === "message") texts.push(blockText((entry as { message?: { content?: unknown } }).message?.content));
			if (entry.type === "compaction") texts.push((entry as { summary?: string }).summary ?? "");
			for (const text of texts) for (const m of text.matchAll(/\bref:([0-9a-f]{8,})\b/gi)) refs.add(m[1]!.toLowerCase());
		}
		return refs;
	};

	const activeCheckpoints = (ctx: ExtensionContext, extra?: { entryId: string; summary: string }) => {
		if (!config.checkpoints) return new Map<string, string>();
		const branch = ctx.sessionManager.getBranch?.() ?? [];
		const all = (ctx.sessionManager as { getEntries?: () => typeof branch }).getEntries?.();
		const map = readBranchCheckpoints(branch, all);
		if (extra) map.set(extra.entryId, extra.summary);
		return map;
	};

	const buildSwapDrafts = (
		ctx: ExtensionContext,
		swap: Swap,
		entries: WindowEntry[],
		tokens: number,
		checkpoints: ReadonlyMap<string, string>,
	): SessionBoundaryDraft[] => {
		const epoch = ledger.epoch + 1;
		ledger = { ...ledger, epoch };
		swapProbe = { epoch, before: tokens, estimated: swap.estimated, fallback: swap.fallback };
		persistLedger();
		monitor(ctx, tokens);
		const retainedEdits = config.checkpoints ? buildRetainedCheckpointEdits(entries.slice(swap.cut), checkpoints) : [];
		return [
			{
				type: "compaction",
				summary: swap.summary,
				firstKeptEntryId: swap.firstKeptId,
				details: { narrow: true, epoch },
			},
			...retainedEdits,
			{
				type: "custom",
				customType: ACTIVITY,
				data: adoption(swap, swapProbe, entries),
			},
		];
	};

	const adoptReadyNow = (ctx: ExtensionContext, projected: ProjectedSessionEntry[], tokens: number): SessionBoundaryDraft[] | undefined => {
		const model = resolveTarget(ctx);
		if (!model || !config.enabled || !isNarrowSelected(ctx) || !synthesis.ready) return;
		const entries = projectEntries(projected);
		const swap = synthesis.adoptReady({
			model,
			entries,
			tokens,
			ledger,
			ephemeral: canStageSlices(model) ? stage.render() : undefined,
			checkpoints: activeCheckpoints(ctx),
			estimate: estimateTokens,
			replacementTokens: summary => estimateTokens(convertToLlm([{
				role: "compactionSummary", summary, timestamp: Date.now(), tokensBefore: tokens,
			}])[0]!),
		});
		if (!swap) return;
		return buildSwapDrafts(ctx, swap, entries, tokens, activeCheckpoints(ctx));
	};

	function tryIdleAdoption(ctx: ExtensionContext) {
		if (!config.enabled || !isNarrowSelected(ctx) || !synthesis.ready) return;
		if (typeof ctx.commitIdleBoundary !== "function" || !ctx.isIdle?.()) return;
		if (typeof ctx.sessionManager.buildSessionProjection !== "function") return;
		const projection = ctx.sessionManager.buildSessionProjection();
		const tokens = lastTokens || ctx.getContextUsage?.()?.tokens || 0;
		const drafts = adoptReadyNow(ctx, projection.entries, tokens);
		if (drafts) ctx.commitIdleBoundary(drafts);
	}

	const evaluateBoundary = (
		ctx: ExtensionContext,
		projected: ProjectedSessionEntry[],
		messages: Message[],
		tokens: number,
		active: boolean,
		prepareOnly = false,
		checkpoints: ReadonlyMap<string, string> = new Map(),
	) => {
		const model = resolveTarget(ctx);
		if (!model || !config.enabled || !isNarrowSelected(ctx)) return;
		const head = projected[0]?.sourceEntry;
		const entries = projectEntries(projected);
		const forkMessages = config.checkpoints ? injectCheckpointsForFork(entries, messages, checkpoints) : messages;
		const decision = synthesis.decide({
			config,
			model,
			entries,
			messages: forkMessages,
			tokens,
			active,
			ledger,
			previous: head?.type === "compaction" ? head.summary : undefined,
			thinkingLevel: ctx.routedModel?.thinkingLevel ?? ctx.thinkingLevel,
			options: { sessionId: ctx.sessionManager.getSessionId() },
			ephemeral: canStageSlices(model) ? stage.render() : undefined,
			checkpoints,
			delegateHardCompaction: true,
			estimate: estimateTokens,
			replacementTokens: summary => estimateTokens(convertToLlm([{
				role: "compactionSummary", summary, timestamp: Date.now(), tokensBefore: tokens,
			}])[0]!),
			complete: (target, context, options) => ctx.modelRegistry.completeSimple(target, context, options),
			recordUsage: (usage, ms) => pi.appendUsage({
				kind: "baton", provider: model.provider, model: model.id, usage, note: "synthesis " + String(ms) + "ms",
			}),
		}, prepareOnly);
		if (decision) return { decision, entries };
	};

	pi.on("turn_end", (event, ctx) => {
		latestCtx = ctx;
		completedToolsInTurn = 0;
		const capturedNote = pendingCheckpointSummary;
		pendingCheckpointSummary = undefined;
		if (!isNarrowSelected(ctx) || !config.enabled || event.message.role !== "assistant") return;
		const msg = event.message;
		if (msg.stopReason === "error" || msg.stopReason === "aborted") return;
		ledger = { ...ledger, turnCount: ledger.turnCount + 1 };
		const tokens = msg.usage.input + msg.usage.cacheRead + msg.usage.cacheWrite;
		if (tokens <= 0) return;
		lastTokens = tokens;
		if (swapProbe && swapProbe.actual === undefined && swapProbe.epoch === ledger.epoch) {
			const measured = { ...swapProbe, actual: tokens };
			swapProbe = measured;
			record({ kind: "measured", probe: measured });
		}
		monitor(ctx, tokens);
		if (tokens < bounds(ctx).softCeilingTokens && !synthesis.busy) return;
		const active = msg.stopReason === "toolUse" || event.toolResults.length > 0 || event.continue;
		const checkpoints = activeCheckpoints(
			ctx,
			capturedNote && event.messageEntryId ? { entryId: event.messageEntryId, summary: capturedNote } : undefined,
		);
		const result = evaluateBoundary(ctx, event.context.contextEntries, event.context.llmMessages, tokens, active, false, checkpoints);
		if (!result) return;
		if (result.decision.kind === "compact") {
			record({ kind: "compacting", reason: result.decision.reason });
			monitor(ctx, tokens);
			return { compact: true };
		}
		return { entries: buildSwapDrafts(ctx, result.decision.swap, result.entries, tokens, checkpoints) };
	});

	pi.on("agent_before_settle", (event, ctx) => {
		latestCtx = ctx;
		if (!isNarrowSelected(ctx) || !config.enabled || !synthesis.ready) return;
		const tokens = lastTokens || ctx.getContextUsage?.()?.tokens || 0;
		const drafts = adoptReadyNow(ctx, event.context.contextEntries, tokens);
		if (drafts) return { entries: drafts };
	});

	// ── /narrow ──────────────────────────────────────────────────────────────
	const statusText = (ctx: ExtensionContext): string => {
		const b = bounds(ctx);
		const usage = ctx.getContextUsage();
		const live = liveTarget(ctx);
		const target = live ? live.provider + "/" + live.id : "(none)";
		const nowText =
			usage?.tokens != null
				? formatTokens(usage.tokens)
				: swapProbe && swapProbe.actual === undefined
					? "~" + formatTokens(swapProbe.estimated) + " (projected)"
					: "?";
		const s = existingStore();
		const refStats = s ? s.stats() : { count: 0, totalBytes: 0 };
		return [
			"narrow " + (isNarrowSelected(ctx) && config.enabled ? "ON" : "off") + " • target " + target,
			"window  soft " + formatTokens(b.softCeilingTokens) + " • hard " + formatTokens(b.hardCeilingTokens) + " • tail " + (config.keepTail ? formatTokens(config.keepRecentTokens) : "off") + " • now " + nowText,
			...(swapProbe ? ["swap    epoch " + String(swapProbe.epoch) + ": predicted " + formatTokens(swapProbe.estimated) + " → " + (swapProbe.actual !== undefined ? "actual " + formatTokens(swapProbe.actual) + " (" + (swapErrorPct(swapProbe)! >= 0 ? "+" : "") + String(swapErrorPct(swapProbe)) + "% error)" : "awaiting first response")] : []),
			...(swapProbe ? ["savings predicted " + savings(swapProbe.before, swapProbe.estimated) + (swapProbe.actual !== undefined ? " • actual " + savings(swapProbe.before, swapProbe.actual) : "")] : []),
			"synthesis   same model (low effort) • " + String(config.synthesisMaxTokens) + " output tokens • " + synthesis.note + " • epoch " + String(ledger.epoch),
			"usage   " + readActivity(ctx.sessionManager.getBranch()).costs,
			"spill   " + (config.spillEnabled ? "on" : "off") + " • default " + formatBytes(config.spillThresholdBytes) + " • read " + formatBytes(config.readSpillThresholdBytes) + " • search " + formatBytes(config.searchSpillThresholdBytes) + " • " + String(refStats.count) + " refs (" + formatBytes(refStats.totalBytes) + ") saved",
			"stage   " + (canStageSlices(live) ? "on" : "n/a (provider-bound)") + " • " + String(stage.list().length) + " slice(s) " + formatBytes(stage.totalBytes()) + " • checkpoints " + (config.checkpoints ? "on" : "off"),
		].join("\n");
	};

	const update = (ctx: ExtensionContext, patch: Partial<NarrowConfig>) => {
		cancelSynthesis(patch.enabled === false ? "Narrow switched off" : "settings changed");
		config = { ...config, ...patch };
		saveConfig(configPath, config);
		config = loadConfig(configPath);
		stage.configure({ maxTotalBytes: config.maxStageBytes, ttlTurns: config.sliceTtlTurns });
		monitor(ctx);
	};

	const enableNarrow = async (ctx: ExtensionContext): Promise<string> => {
		const current = ctx.model && ctx.model.api !== VIRTUAL_API ? ctx.model : undefined;
		const target = current ?? resolveTarget(ctx);
		if (!target) return "Select a physical model first, then /window on.";
		update(ctx, { enabled: true, lastTarget: { provider: target.provider, id: target.id } });
		registeredFingerprint = undefined;
		register(target as Model<Api>);
		const vm = ctx.modelRegistry.find(VIRTUAL_PROVIDER, VIRTUAL_ID);
		if (!vm || !(await pi.setModel(vm))) throw new Error("Could not select narrow/active.");
		monitor(ctx);
		return "sliding window on → " + target.provider + "/" + target.id;
	};

	const disableNarrow = async (ctx: ExtensionContext): Promise<string> => {
		persistLedger();
		update(ctx, { enabled: false });
		stage.clear();
		const target = resolveTarget(ctx);
		if (target && isNarrowSelected(ctx)) await pi.setModel(target);
		unregister();
		return "sliding window off";
	};

	const forceSwapNow = (ctx: ExtensionContext) => {
		if (!config.enabled || !isNarrowSelected(ctx)) return;
		const projection = ctx.sessionManager.buildSessionProjection();
		const tokens = ctx.getContextUsage()?.tokens ?? lastTokens;
		evaluateBoundary(ctx, projection.entries, convertToLlm(projection.messages), tokens, !ctx.isIdle(), true, activeCheckpoints(ctx));
	};

	const inspectorData = (ctx: ExtensionContext): WindowInspectorData => {
		const b = bounds(ctx);
		const target = liveTarget(ctx);
		const usage = ctx.getContextUsage();
		const s = existingStore();
		const refStats = s ? s.stats() : { count: 0, totalBytes: 0 };
		return {
			enabled: isNarrowSelected(ctx) && config.enabled,
			targetLabel: target ? target.provider + "/" + target.id : "no target",
			tokens: usage?.tokens ?? undefined,
			contextWindow: target?.contextWindow ?? 0,
			softCeilingTokens: b.softCeilingTokens,
			hardCeilingTokens: b.hardCeilingTokens,
			keepRecentTokens: config.keepRecentTokens,
			keepTail: config.keepTail,
			epoch: ledger.epoch,
			synthesisMaxTokens: config.synthesisMaxTokens,
			synthesisNote: synthesis.note,
			...readActivity(ctx.sessionManager.getBranch()),
			spillEnabled: config.spillEnabled,
			spillThresholdBytes: config.spillThresholdBytes,
			readSpillThresholdBytes: config.readSpillThresholdBytes,
			searchSpillThresholdBytes: config.searchSpillThresholdBytes,
			spillRetentionBytes: config.spillRetentionBytes,
			stagedCount: stage.list().length,
			stagedBytes: stage.totalBytes(),
			checkpoints: config.checkpoints,
			...(swapProbe ? { swapProbe } : {}),
			refsTotalCount: refStats.count,
			refsTotalBytes: refStats.totalBytes,
		};
	};

	const bool = (v: string | undefined) => v === "on" || v === "true" || v === "1";

	const windowCommand = {
		description: "Sliding window: [inspect|activity|refs|synthesis|on|off|status|soft 136k|tail 30k|output 8192|spill on|off|checkpoints on|off|swap]",
		getArgumentCompletions: (prefix: string) =>
			["inspect", "activity", "refs", "synthesis", "on", "off", "status", "soft ", "tail ", "output ", "spill ", "checkpoints ", "swap"]
				.filter((v) => v.startsWith(prefix.trim()))
				.map((v) => ({ value: v, label: v })),
		handler: async (args: string, ctx: ExtensionContext) => {
			latestCtx = ctx;
			config = loadConfig(configPath);
			const trimmed = args.trim();
			const [verb = "", ...rest] = trimmed.split(/\s+/);
			const arg = rest.join(" ");
			const say = (m: string, level: "info" | "warning" | "error" = "info") => ctx.ui.notify(m, level);

			if (verb === "refs") {
				const s = existingStore();
				const refs = s ? s.listRecent(500) : [];
				return say(refs.length
					? refs.map(r => `ref:${r.ref} ${r.toolName} ${r.sourcePath ?? r.label ?? ""} ${r.lineCount}L ${formatBytes(r.byteLen)}`).join("\n")
					: "No spilled refs.");
			}
			if (verb === "synthesis") {
				return say(readActivity(ctx.sessionManager.getBranch()).document ?? "No completed synthesis on this branch.");
			}
			if (verb === "" || verb === "inspect" || verb === "activity") {
				if (!ctx.hasUI || typeof ctx.ui.custom !== "function") {
					if (verb === "activity") {
						const history = readActivity(ctx.sessionManager.getBranch());
						return say([history.costs, ...history.activity].join("\n"));
					}
					return say(statusText(ctx));
				}
				const initialTab: WindowTab = verb === "activity" ? "activity" : "window";
				await openWindowInspector(ctx, {
					data: inspectorData(ctx),
					initialTab,
					onRefresh: () => {
						config = loadConfig(configPath);
						return inspectorData(ctx);
					},
					onConfigure: async (patch: WindowConfigPatch) => {
						const { enabled, ...restPatch } = patch;
						if (Object.keys(restPatch).length > 0) update(ctx, restPatch);
						if (enabled === true && !(isNarrowSelected(ctx) && config.enabled)) {
							const msg = await enableNarrow(ctx);
							if (msg.startsWith("Select a physical model")) throw new Error(msg);
						} else if (enabled === false && (isNarrowSelected(ctx) || config.enabled)) {
							await disableNarrow(ctx);
						}
						return inspectorData(ctx);
					},
					onForceSwap: () => {
						forceSwapNow(ctx);
						return inspectorData(ctx);
					},
				}, refresh => { refreshInspector = refresh; }).finally(() => { refreshInspector = undefined; });
				return;
			}

			switch (verb) {
				case "on": {
					try {
						const msg = await enableNarrow(ctx);
						return say(msg, msg.startsWith("Select a physical model") ? "warning" : "info");
					} catch (err) {
						return say(err instanceof Error ? err.message : String(err), "error");
					}
				}
				case "off":
					return say(await disableNarrow(ctx));
				case "tail": {
					const off = /^(off|0|none)$/i.test(arg.trim());
					const n = off ? 0 : parseTokenCount(arg);
					if (n === undefined) return say("Usage: /window tail 30k | off (tokens)", "warning");
					update(ctx, n ? { keepRecentTokens: n, keepTail: true } : { keepTail: false });
					return say(statusText(ctx));
				}
				case "soft":
				case "output": {
					const n = parseTokenCount(arg);
					if (!n) return say("Usage: /window " + verb + " " + (verb === "output" ? "8192" : "136k"), "warning");
					update(ctx, verb === "soft" ? { softCeilingTokens: n } : { synthesisMaxTokens: n });
					return say(statusText(ctx));
				}
				case "baton":
				case "baton-thinking":
					return say("Synthesis uses the active model at low effort. /window output sets the token budget.");
				case "spill":
					update(ctx, { spillEnabled: bool(arg) });
					return say("spill " + (config.spillEnabled ? "on" : "off"));
				case "checkpoints":
					update(ctx, { checkpoints: bool(arg) });
					return say("checkpoints " + (config.checkpoints ? "on" : "off"));
				case "swap": {
					forceSwapNow(ctx);
					return say("synthesis: " + synthesis.note + ". A ready document swaps immediately.");
				}
				case "dealer-sealed":
					if (arg) {
						ledger = closeDealer(ledger, arg);
						return say("closed dealer " + arg);
					}
					return undefined;
				case "status":
					return say(statusText(ctx));
				default:
					return say("Unknown /window argument \"" + trimmed + "\" (expected inspect | activity | refs | synthesis | on | off | status | soft | tail | output | spill | checkpoints | swap)", "warning");
			}
		},
	};

	pi.registerCommand("window", windowCommand);
	pi.registerCommand("narrow", {
		...windowCommand,
		description: "Alias for /window (sliding window inspector and controls)",
	});
}
