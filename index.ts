/**
 * pi-narrow: a zero-delay sliding window for stock pi.
 *
 * `/narrow on` wraps the active physical model in the virtual model narrow/active. From then on:
 *  - big tool outputs are spilled to SQLite before they enter history (short mechanical preview + ref:<hash>),
 *  - un-edited read text rides one or two turns on ModelRoute.ephemeralTail, never in history,
 *  - at the soft ceiling a background helper (default meta/muse-ember-1.0) digests the aged PROSE only,
 *  - a turn boundary swaps in a mechanical ledger, prose digest and recent tail when that reduces the projected
 *    prompt size. A deterministic fallback can reclaim space past the hard ceiling without a helper call.
 *
 * All knobs live in ~/.pi/agent/narrow.json and /narrow.
 */
import { existsSync, readFileSync } from "node:fs";
import type { Api, Model } from "@earendil-works/pi-ai";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { convertToLlm, estimateTokens } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	openWindowInspector,
	type WindowConfigPatch,
	type WindowInspectorData,
	type WindowTab,
} from "./src/tui/window-inspector.ts";
import {
	blockText,
	buildProseTranscript,
	chooseKeepFrom,
	closeDealer,
	createEmptyLedger,
	defaultArtifactsDbPath,
	defaultConfigPath,
	defaultModelsStorePath,
	EphemeralSliceStage,
	effectiveWindowBounds,
	estimateTextTokens,
	fallbackProse,
	formatBytes,
	formatTokens,
	loadConfig,
	type MechanicalLedger,
	NarrowArtifactStore,
	type NarrowConfig,
	parseTokenCount,
	projectSwapTokens,
	type RawTurn,
	recordToolResult,
	renderBatonSummary,
	resolveBatonModel,
	runBatonSynthesis,
	saveConfig,
	selectCut,
	swapErrorPct,
	type SwapProbe,
	spillToolOutput,
} from "./src/engine/index.ts";

const VIRTUAL_PROVIDER = "narrow";
const VIRTUAL_ID = "active";
const VIRTUAL_API = "pi-virtual";
const LEDGER_ENTRY = "pi-narrow.ledger";

interface StagedBaton {
	firstKeptId: string | null;
	proseDigest: string;
	keptTokens: number;
	tokensAtPrep: number;
	helper: string;
	/** Last turn the digest covers; later turns must survive a clean-baton swap. */
	preparedThroughId?: string;
}

function entryToTurn(entry: SessionEntry): RawTurn | undefined {
	if (entry.type !== "message") return undefined;
	const m = entry.message as unknown as { role: string; content?: unknown };
	if (m.role === "user") {
		const text = blockText(m.content);
		return { id: entry.id, role: "user", text, estimatedTokens: estimateTextTokens(text), safeCutPoint: true };
	}
	if (m.role === "assistant") {
		const blocks = Array.isArray(m.content) ? (m.content as Array<Record<string, unknown>>) : [];
		const text = blockText(blocks);
		const calls = blocks
			.filter((b) => b.type === "toolCall")
			.map((b) => {
				const args = (b.arguments ?? {}) as Record<string, unknown>;
				const label = typeof args.path === "string" ? args.path : undefined;
				return { name: String(b.name), ...(label ? { label } : {}) };
			});
		const extra = blocks.filter((b) => b.type === "toolCall" || b.type === "thinking").reduce((n, b) => n + JSON.stringify(b).length, 0);
		return {
			id: entry.id,
			role: "assistant",
			text,
			toolCalls: calls,
			estimatedTokens: estimateTextTokens(text) + Math.ceil(extra / 4),
			safeCutPoint: false,
		};
	}
	if (m.role === "toolResult") {
		const text = blockText(m.content);
		return { id: entry.id, role: "toolResult", text: "", estimatedTokens: estimateTextTokens(text), safeCutPoint: false };
	}
	return { id: entry.id, role: "other", text: "", estimatedTokens: 0, safeCutPoint: false };
}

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
	let staged: StagedBaton | undefined;
	let job: { abort: AbortController; startedAtTokens: number } | undefined;
	let lastBatonNote = "idle";
	let swapProbe: SwapProbe | undefined;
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
		return t ? (ctx.modelRegistry.find(t.provider, t.id) as Model<Api> | undefined) : undefined;
	};

	// ── virtual model registration ───────────────────────────────────────────
	const register = (target: Model<Api> | undefined, cached?: Record<string, any>) => {
		const levels = target ? getSupportedThinkingLevels(target) : (["off"] as const);
		const contextWindow = target?.contextWindow ?? cached?.contextWindow ?? 0;
		const maxTokens = target?.maxTokens ?? cached?.maxTokens ?? 0;
		const input = target?.input ?? cached?.input ?? ["text", "image"];
		const fp = JSON.stringify([config.lastTarget, levels, contextWindow, maxTokens, input]);
		if (fp === registeredFingerprint) return;
		registeredFingerprint = fp;
		pi.registerVirtualModel({
			provider: VIRTUAL_PROVIDER,
			id: VIRTUAL_ID,
			name: config.lastTarget ? `Narrow • ${config.lastTarget.id}` : "Narrow (active)",
			thinkingLevels: [...levels],
			contextWindow,
			maxTokens,
			input,
			route(req, ctx) {
				const physical = resolveTarget(ctx);
				if (!physical) throw new Error("pi-narrow: no target model. Select a model, then run /narrow on.");
				const withTail = req.purpose === "prompt" || req.purpose === "continuation" || req.purpose === "retry" || req.purpose === "subagent";
				const tail = withTail && config.stageReadSlices ? stage.render() : undefined;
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
		if (json === restoredLedgerJson) return; // never on in this session: write nothing
		restoredLedgerJson = json;
		pi.appendEntry(LEDGER_ENTRY, ledger);
	};
	const restoreLedger = (ctx: ExtensionContext) => {
		ledger = createEmptyLedger();
		for (const e of ctx.sessionManager.getBranch()) {
			if (e.type === "custom" && e.customType === LEDGER_ENTRY && e.data) ledger = e.data as MechanicalLedger;
		}
		restoredLedgerJson = JSON.stringify(ledger);
	};

	const abortJob = () => {
		job?.abort.abort();
		job = undefined;
	};

	pi.on("session_start", async (_e, ctx) => {
		config = loadConfig(configPath);
		stage.configure({ maxTotalBytes: config.maxStageBytes, ttlTurns: config.sliceTtlTurns });
		stage.clear();
		staged = undefined;
		abortJob();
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
		} else {
			unregister();
		}
	});
	pi.on("session_shutdown", async () => {
		abortJob();
		persistLedger();
		store?.close();
		store = undefined;
	});
	pi.on("session_tree", async () => {
		abortJob();
		staged = undefined;
		stage.clear();
	});

	// Consume the slice on a successful reply, before its tools can stage new reads.
	pi.on("message_end", (event, ctx) => {
		if (!config.enabled || !isNarrowSelected(ctx) || event.message.role !== "assistant") return;
		if (event.message.stopReason !== "error" && event.message.stopReason !== "aborted") stage.advanceTurn();
	});

	// ── spill + stage + ledger (tool_result runs before the result enters history) ──
	pi.on("tool_result", async (event, ctx) => {
		const name = event.toolName;
		const raw = blockText(event.content);
		const input = event.input as Record<string, unknown>;
		const path = typeof input.path === "string" ? input.path : undefined;

		if ((name === "edit" || name === "write") && !event.isError && path) stage.evict(path, ctx.cwd);

		if (!isNarrowSelected(ctx) || !config.enabled) return undefined;

		const spill = spillToolOutput({
			toolName: name,
			input,
			rawText: raw,
			isError: event.isError,
			cwd: ctx.cwd,
			config,
			store: openStore,
			stage,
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
	const bounds = (ctx: ExtensionContext) => effectiveWindowBounds(config, resolveTarget(ctx)?.contextWindow);

	const startBaton = (ctx: ExtensionContext, turns: RawTurn[], tokens: number) => {
		if (job || staged) return;
		const { softCeilingTokens, keepRecentTokens } = bounds(ctx);
		void softCeilingTokens;
		const cut = selectCut(turns, config.keepTail, keepRecentTokens);
		if (!cut.aged.some((turn) => turn.role !== "other")) return;
		const resolution = resolveBatonModel(config.batonModel, config.batonThinkingLevel, resolveTarget(ctx), {
			find: (p, id) => ctx.modelRegistry.find(p, id) as Model<Api> | undefined,
			getAvailable: () => ctx.modelRegistry.getAvailable() as Model<Api>[],
		});
		if (!resolution) {
			lastBatonNote = "no helper model available";
			return;
		}
		const abort = new AbortController();
		job = { abort, startedAtTokens: tokens };
		lastBatonNote = `preparing via ${resolution.model.id}`;
		const preparedThroughId = turns.at(-1)?.id;
		const prose = buildProseTranscript(cut.aged);
		runBatonSynthesis({
			model: resolution.model,
			thinkingLevel: resolution.thinkingLevel,
			maxTokens: config.batonMaxTokens,
			previousDigest: ledger.lastProseDigest,
			prose,
			signal: abort.signal,
			complete: (model, context, options) => ctx.modelRegistry.completeSimple(model, context as never, options as never),
		})
			.then((res) => {
				if (abort.signal.aborted) return;
				pi.appendUsage({
					kind: "baton",
					provider: res.model.provider,
					model: res.model.id,
					usage: res.usage,
					note: `prose digest ${res.durationMs}ms`,
				});
				staged = {
					firstKeptId: cut.firstKeptId,
					proseDigest: res.proseDigest,
					keptTokens: cut.keptTokens,
					tokensAtPrep: tokens,
					helper: `${res.model.provider}/${res.model.id}`,
					...(preparedThroughId ? { preparedThroughId } : {}),
				};
				lastBatonNote = `ready (${res.durationMs}ms, ${res.model.id})`;
			})
			.catch((err) => {
				if (!abort.signal.aborted) lastBatonNote = `helper failed: ${err instanceof Error ? err.message : String(err)}`;
			})
			.finally(() => {
				if (job?.abort === abort) job = undefined;
			});
	};

	pi.on("turn_end", async (event, ctx) => {
		if (!isNarrowSelected(ctx) || !config.enabled) return undefined;
		ledger = { ...ledger, turnCount: ledger.turnCount + 1 };

		const msg = event.message as unknown as {
			role: string;
			stopReason?: string;
			usage?: { input: number; cacheRead: number; cacheWrite: number };
		};
		const tokens = msg.role === "assistant" && msg.usage ? msg.usage.input + msg.usage.cacheRead + msg.usage.cacheWrite : 0;
		if (tokens <= 0) return undefined;

		// First response after a swap: its reported prompt size is the real post-swap context use.
		if (swapProbe && swapProbe.actual === undefined && swapProbe.epoch === ledger.epoch) {
			swapProbe = { ...swapProbe, actual: tokens };
		}

		const { softCeilingTokens, hardCeilingTokens, keepRecentTokens } = bounds(ctx);
		if (tokens < softCeilingTokens) return undefined;
		const pes = event.context.contextEntries;
		const entries = pes.map((e) => e.sourceEntry).filter((e) => e.type !== "compaction");
		const turns = entries.map(entryToTurn).filter((t): t is RawTurn => t !== undefined);
		const midRun = msg.stopReason === "toolUse";

		/** Compare the same next request with and without replacing its old messages. */
		const projectPostSwap = (keepFrom: string | null, summary: string): number | undefined => {
			const keptAt = keepFrom === null ? pes.length : pes.findIndex((pe) => pe.sourceEntry.id === keepFrom);
			const boundary = keptAt < 0 ? pes.length : keptAt;
			const trailingFrom = pes.findIndex((pe) => pe.sourceEntry.id === event.messageEntryId);
			const split = trailingFrom < 0 ? pes.length : trailingFrom;
			let estimatedPrompt = 0;
			let estimatedDropped = 0;
			let estimatedTrailing = 0;
			let allTrailing = 0;
			let dropsConversation = false;
			pes.forEach((pe, i) => {
				for (const m of convertToLlm(pe.messages)) {
					const t = estimateTokens(m);
					const dropped = i < boundary && m.role !== "system";
					if (dropped && pe.sourceEntry.type !== "compaction") dropsConversation = true;
					if (i < split) {
						estimatedPrompt += t;
						if (dropped) estimatedDropped += t;
					} else {
						allTrailing += t;
						if (!dropped) estimatedTrailing += t;
					}
				}
			});
			if (!dropsConversation) return undefined;
			const [wrapped] = convertToLlm([{ role: "compactionSummary", summary, tokensBefore: tokens, timestamp: event.message.timestamp }]);
			const base = { reportedTokens: tokens, estimatedPrompt };
			const projected = projectSwapTokens({ ...base, estimatedDropped, estimatedTrailing, summaryTokens: estimateTokens(wrapped) });
			const unmodified = projectSwapTokens({ ...base, estimatedDropped: 0, estimatedTrailing: allTrailing, summaryTokens: 0 });
			return projected < unmodified ? projected : undefined;
		};

		const keptTokensFrom = (keepFrom: string | null): number => {
			if (keepFrom === null) return 0;
			const at = turns.findIndex((t) => t.id === keepFrom);
			return at < 0 ? 0 : turns.slice(at).reduce((n, t) => n + t.estimatedTokens, 0);
		};

		const trySwap = (keepFrom: string | null, proseDigest: string, fallback: boolean) => {
			const epoch = ledger.epoch + 1;
			const summary = renderBatonSummary({ ledger, proseDigest, epoch, tokensBefore: tokens, keptTokens: keptTokensFrom(keepFrom), fallback });
			const estimated = projectPostSwap(keepFrom, summary);
			if (estimated === undefined) return undefined;
			abortJob();
			staged = undefined;
			ledger = { ...ledger, epoch, ...(!fallback ? { lastProseDigest: proseDigest } : {}) };
			lastBatonNote = fallback ? `burst fallback epoch ${epoch}` : `swapped epoch ${epoch}`;
			swapProbe = { epoch, estimated };
			persistLedger();
			return { entries: [{ type: "compaction" as const, summary, firstKeptEntryId: keepFrom, details: { narrow: true, epoch } }] };
		};

		const cut = selectCut(turns, config.keepTail, keepRecentTokens);
		const currentKeep = chooseKeepFrom({ stagedFirstKeptId: cut.firstKeptId, turns, midRun });
		const stagedCut = staged?.firstKeptId;
		if (stagedCut && !turns.some((t) => t.id === stagedCut)) staged = undefined;
		if (staged) {
			const keepFrom = chooseKeepFrom({
				stagedFirstKeptId: staged.firstKeptId,
				...(staged.preparedThroughId ? { preparedThroughId: staged.preparedThroughId } : {}),
				turns,
				midRun,
			});
			const swap = trySwap(keepFrom, staged.proseDigest, false);
			if (swap) return swap;
			// Once more history can age out, prepare a digest that covers the larger prefix.
			if (keepFrom !== currentKeep) staged = undefined;
		}

		if (tokens >= hardCeilingTokens) {
			const users = turns.filter((t) => t.role === "user").map((t) => t.text);
			return trySwap(currentKeep, fallbackProse(ledger, users), true);
		}

		startBaton(ctx, turns, tokens);
		return undefined;
	});

	// ── /narrow ──────────────────────────────────────────────────────────────
	const statusText = (ctx: ExtensionContext): string => {
		const b = bounds(ctx);
		const usage = ctx.getContextUsage();
		const target = config.lastTarget ? `${config.lastTarget.provider}/${config.lastTarget.id}` : "(none)";
		// pi reports unknown usage until the first response after a compaction; show our projection meanwhile.
		const nowText =
			usage?.tokens != null
				? formatTokens(usage.tokens)
				: swapProbe && swapProbe.actual === undefined
					? `~${formatTokens(swapProbe.estimated)} (projected)`
					: "?";
		const s = existingStore();
		const refStats = s ? s.stats() : { count: 0, totalBytes: 0 };
		return [
			`narrow ${isNarrowSelected(ctx) && config.enabled ? "ON" : "off"} • target ${target}`,
			`window  soft ${formatTokens(b.softCeilingTokens)} • hard ${formatTokens(b.hardCeilingTokens)} • tail ${config.keepTail ? formatTokens(b.keepRecentTokens) : "off (clean baton)"} • now ${nowText}`,
			...(swapProbe ? [`swap    epoch ${swapProbe.epoch}: predicted ${formatTokens(swapProbe.estimated)} → ${swapProbe.actual !== undefined ? `actual ${formatTokens(swapProbe.actual)} (${swapErrorPct(swapProbe)! >= 0 ? "+" : ""}${swapErrorPct(swapProbe)}% error)` : "awaiting first response"}`] : []),
			`baton   ${config.batonModel} (${config.batonThinkingLevel}) • ${lastBatonNote} • epoch ${ledger.epoch}`,
			`spill   ${config.spillEnabled ? "on" : "off"} • default ${formatBytes(config.spillThresholdBytes)} • read ${formatBytes(config.readSpillThresholdBytes)} • search ${formatBytes(config.searchSpillThresholdBytes)} • ${refStats.count} refs (${formatBytes(refStats.totalBytes)}) saved`,
			`stage   ${config.stageReadSlices ? "on" : "off"} • ${stage.list().length} slice(s) ${formatBytes(stage.totalBytes())}`,
		].join("\n");
	};

	const update = (patch: Partial<NarrowConfig>) => {
		config = { ...config, ...patch };
		saveConfig(configPath, config);
		config = loadConfig(configPath);
		stage.configure({ maxTotalBytes: config.maxStageBytes, ttlTurns: config.sliceTtlTurns });
	};

	const enableNarrow = async (ctx: ExtensionContext): Promise<string> => {
		const current = ctx.model && ctx.model.api !== VIRTUAL_API ? ctx.model : undefined;
		const target = current ?? resolveTarget(ctx);
		if (!target) return "Select a physical model first, then /window on.";
		update({ enabled: true, lastTarget: { provider: target.provider, id: target.id } });
		registeredFingerprint = undefined;
		register(target as Model<Api>);
		const vm = ctx.modelRegistry.find(VIRTUAL_PROVIDER, VIRTUAL_ID);
		if (!vm || !(await pi.setModel(vm))) throw new Error("Could not select narrow/active.");
		return `sliding window on → ${target.provider}/${target.id}`;
	};

	const disableNarrow = async (ctx: ExtensionContext): Promise<string> => {
		persistLedger();
		update({ enabled: false });
		abortJob();
		staged = undefined;
		stage.clear();
		const target = resolveTarget(ctx);
		if (target && isNarrowSelected(ctx)) await pi.setModel(target);
		unregister();
		return "sliding window off";
	};

	const forceSwapNow = (ctx: ExtensionContext) => {
		const entries = ctx.sessionManager.getBranch().filter((e) => e.type !== "compaction");
		const turns = entries.map(entryToTurn).filter((t): t is RawTurn => t !== undefined);
		startBaton(ctx, turns, ctx.getContextUsage()?.tokens ?? 0);
	};

	const inspectorData = (ctx: ExtensionContext): WindowInspectorData => {
		const b = bounds(ctx);
		const target = resolveTarget(ctx);
		const usage = ctx.getContextUsage();
		const s = existingStore();
		const refStats = s ? s.stats() : { count: 0, totalBytes: 0 };
		return {
			enabled: isNarrowSelected(ctx) && config.enabled,
			targetLabel: config.lastTarget ? `${config.lastTarget.provider}/${config.lastTarget.id}` : "(none)",
			tokens: usage?.tokens ?? undefined,
			contextWindow: target?.contextWindow ?? ctx.model?.contextWindow ?? 0,
			softCeilingTokens: b.softCeilingTokens,
			hardCeilingTokens: b.hardCeilingTokens,
			keepRecentTokens: b.keepRecentTokens,
			keepTail: config.keepTail,
			epoch: ledger.epoch,
			batonModel: config.batonModel,
			batonThinkingLevel: config.batonThinkingLevel,
			batonNote: lastBatonNote,
			spillEnabled: config.spillEnabled,
			spillThresholdBytes: config.spillThresholdBytes,
			readSpillThresholdBytes: config.readSpillThresholdBytes,
			searchSpillThresholdBytes: config.searchSpillThresholdBytes,
			stageReadSlices: config.stageReadSlices,
			stagedCount: stage.list().length,
			stagedBytes: stage.totalBytes(),
			...(swapProbe ? { swapProbe } : {}),
			refs: s ? s.listRecent(500) : [],
			refsTotalCount: refStats.count,
			refsTotalBytes: refStats.totalBytes,
		};
	};

	const bool = (v: string | undefined) => v === "on" || v === "true" || v === "1";

	const windowCommand = {
		description: "Sliding window: [inspect|refs|on|off|status|soft 136k|hard 180k|tail 30k|baton <id>|spill on|off|stage on|off|swap]",
		getArgumentCompletions: (prefix: string) =>
			["inspect", "refs", "on", "off", "status", "soft ", "hard ", "tail ", "baton ", "baton-thinking ", "spill ", "stage ", "swap"]
				.filter((v) => v.startsWith(prefix.trim()))
				.map((v) => ({ value: v, label: v })),
		handler: async (args: string, ctx: ExtensionContext) => {
			config = loadConfig(configPath);
			const trimmed = args.trim();
			const [verb = "", ...rest] = trimmed.split(/\s+/);
			const arg = rest.join(" ");
			const say = (m: string, level: "info" | "warning" | "error" = "info") => ctx.ui.notify(m, level);

			if (verb === "" || verb === "inspect" || verb === "refs") {
				if (!ctx.hasUI || typeof ctx.ui.custom !== "function") {
					return say(statusText(ctx));
				}
				const initialTab: WindowTab = verb === "refs" ? "refs" : "window";
				await openWindowInspector(ctx, {
					data: inspectorData(ctx),
					initialTab,
					onRefresh: () => {
						config = loadConfig(configPath);
						return inspectorData(ctx);
					},
					onConfigure: async (patch: WindowConfigPatch) => {
						const { enabled, ...restPatch } = patch;
						if (Object.keys(restPatch).length > 0) update(restPatch);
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
				});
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
				case "soft":
				case "hard":
				case "tail": {
					if (verb === "tail" && (arg === "off" || arg === "none")) {
						update({ keepTail: false });
						return say("tail off: swaps drop to a clean baton");
					}
					const n = parseTokenCount(arg);
					if (!n) return say(`Usage: /window ${verb} 136k`, "warning");
					update(verb === "soft" ? { softCeilingTokens: n } : verb === "hard" ? { hardCeilingTokens: n } : { keepRecentTokens: n, keepTail: true });
					return say(statusText(ctx));
				}
				case "baton":
					if (!arg) return say(`baton model: ${config.batonModel}`);
					update({ batonModel: arg });
					return say(`baton model → ${config.batonModel}`);
				case "baton-thinking":
					update({ batonThinkingLevel: arg === "low" || arg === "minimal" ? arg : "off" });
					return say(`baton thinking → ${config.batonThinkingLevel}`);
				case "spill":
					update({ spillEnabled: bool(arg) });
					return say(`spill ${config.spillEnabled ? "on" : "off"}`);
				case "stage":
					update({ stageReadSlices: bool(arg) });
					return say(`stage ${config.stageReadSlices ? "on" : "off"}`);
				case "swap": {
					forceSwapNow(ctx);
					return say(`baton: ${lastBatonNote}. It swaps at the next turn boundary once above the soft ceiling.`);
				}
				case "dealer-sealed":
					if (arg) {
						ledger = closeDealer(ledger, arg);
						return say(`closed dealer ${arg}`);
					}
					return undefined;
				case "status":
					return say(statusText(ctx));
				default:
					return say(`Unknown /window argument "${trimmed}" (expected inspect | refs | on | off | status | soft | hard | tail | baton | spill | stage | swap)`, "warning");
			}
		},
	};

	pi.registerCommand("window", windowCommand);
	pi.registerCommand("narrow", {
		...windowCommand,
		description: "Alias for /window (sliding window inspector and controls)",
	});
}
