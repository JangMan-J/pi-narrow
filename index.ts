/** Pi extension: route to the selected physical model, spill tools and compact at turn boundaries. */
import { existsSync, readFileSync } from "node:fs";
import type { Api, Message, Model } from "@earendil-works/pi-ai";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ProjectedSessionEntry } from "@earendil-works/pi-coding-agent";
import { convertToLlm, estimateTokens } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { ACTIVITY, activityOf, adoption, readActivity, renderActivity, savings, type Activity, type WindowProbe } from "./src/tui/activity.ts";
import { NarrowStatus } from "./src/tui/status.ts";
import {
	openWindowInspector,
	parseByteInput,
	type WindowConfigPatch,
	type WindowInspectorData,
	type WindowTab,
} from "./src/tui/window-inspector.ts";
import {
	blockText,
	closeDealer,
	createEmptyLedger,
	defaultArtifactsDbPath,
	defaultConfigPath,
	defaultModelsStorePath,
	EphemeralSliceStage,
	effectiveWindowBounds,
	formatBytes,
	formatTokens,
	loadConfig,
	type MechanicalLedger,
	NarrowArtifactStore,
	type NarrowConfig,
	parseTokenCount,
	recordToolResult,
	saveConfig,
	swapErrorPct,
	spillToolOutput,
	SynthesisWindow,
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
	pi.registerEntryRenderer(ACTIVITY, renderActivity);
	const record = (event: Activity) => {
		try {
			pi.appendEntry(ACTIVITY, event);
		} catch {
			// A failed notice should not invalidate a usable document.
		}
	};
	const synthesis = new SynthesisWindow(event => {
		footer.setPhase(event.kind);
		record(event);
		if (event.kind === "ready" || event.kind === "failed") refreshInspector?.();
	});
	const cancelSynthesis = (reason: string) => synthesis.cancel(synthesis.busy ? reason : undefined);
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

	const bounds = (ctx: ExtensionContext) => effectiveWindowBounds(config, resolveTarget(ctx)?.contextWindow);
	const monitor = (ctx: ExtensionContext, tokens?: number, selected = isNarrowSelected(ctx)) => {
		if (!ctx.hasUI || !config.enabled || !config.lastTarget) return footer.close();
		const target = resolveTarget(ctx);
		if (!selected || !target) return footer.update(ctx.ui, "", "paused");
		const { softCeilingTokens, hardCeilingTokens } = effectiveWindowBounds(config, target.contextWindow);
		const pending = swapProbe && swapProbe.actual === undefined ? swapProbe : undefined;
		const current = tokens ?? ctx.getContextUsage()?.tokens;
		const now = pending ? `~${formatTokens(pending.estimated)}` : current != null ? formatTokens(current) : "?";
		const caps = `${now}/${formatTokens(softCeilingTokens)}/${formatTokens(hardCeilingTokens)}`;
		if (synthesis.busy || (!pending && footer.holding && tokens !== undefined && tokens >= softCeilingTokens)) {
			return footer.update(ctx.ui, caps);
		}
		footer.update(ctx.ui, caps, pending?.fallback ? "fallback" : ledger.epoch ? `epoch ${ledger.epoch}` : "monitoring");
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
		swapProbe = undefined;
		for (const e of ctx.sessionManager.getBranch()) {
			if (e.type === "compaction") swapProbe = undefined;
			const event = activityOf(e);
			if (event?.kind === "adopted" || event?.kind === "measured") swapProbe = event.probe;
			if (e.type === "custom" && e.customType === LEDGER_ENTRY && e.data) ledger = e.data as MechanicalLedger;
		}
		restoredLedgerJson = JSON.stringify(ledger);
	};

	pi.on("session_start", async (_e, ctx) => {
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
		cancelSynthesis(`session ${event.reason}`);
		footer.close();
		persistLedger();
		store?.close();
		store = undefined;
	});
	pi.on("session_tree", (_e, ctx) => {
		cancelSynthesis("branch changed");
		stage.clear();
		restoreLedger(ctx);
		monitor(ctx);
	});
	pi.on("session_compact", (_event, ctx) => {
		cancelSynthesis("another compaction changed the window");
		stage.clear();
		swapProbe = undefined;
		monitor(ctx);
	});
	pi.on("model_select", (event, ctx) => {
		const selected = event.model.provider === VIRTUAL_PROVIDER && event.model.id === VIRTUAL_ID;
		if (!selected) {
			cancelSynthesis("model changed");
			stage.clear();
			if (config.enabled && event.previousModel?.provider === VIRTUAL_PROVIDER) {
				record({ kind: "inactive", reason: `${event.model.provider}/${event.model.id} selected instead of Narrow` });
			}
		}
		monitor(ctx, undefined, selected);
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
	const boundary = (
		ctx: ExtensionContext, projected: ProjectedSessionEntry[], messages: Message[], tokens: number,
		active: boolean, prepareOnly = false,
	) => {
		const model = resolveTarget(ctx);
		if (!model || !config.enabled || !isNarrowSelected(ctx)) return;
		const head = projected[0]?.sourceEntry;
		const entries = projected.map(({ sourceEntry, messages }) => ({
			id: sourceEntry.id,
			head: sourceEntry.type === "compaction",
			messages: convertToLlm(messages),
		})).filter(e => e.messages.length > 0);
		const swap = synthesis.boundary({
			config, model, entries, messages, tokens, active, ledger,
			previous: head?.type === "compaction" ? head.summary : undefined,
			thinkingLevel: ctx.routedModel?.thinkingLevel ?? ctx.thinkingLevel,
			options: { sessionId: ctx.sessionManager.getSessionId() },
			ephemeral: config.stageReadSlices ? stage.render() : undefined,
			estimate: estimateTokens,
			replacementTokens: summary => estimateTokens(convertToLlm([{
				role: "compactionSummary", summary, timestamp: Date.now(), tokensBefore: tokens,
			}])[0]!),
			complete: (target, context, options) => ctx.modelRegistry.completeSimple(target, context, options),
			recordUsage: (usage, ms) => pi.appendUsage({
				kind: "baton", provider: model.provider, model: model.id, usage, note: `synthesis ${ms}ms`,
			}),
		}, prepareOnly);
		if (swap) return { swap, entries };
	};

	pi.on("turn_end", (event, ctx) => {
		if (!isNarrowSelected(ctx) || !config.enabled || event.message.role !== "assistant") return;
		const msg = event.message;
		if (msg.stopReason === "error" || msg.stopReason === "aborted") return;
		ledger = { ...ledger, turnCount: ledger.turnCount + 1 };
		const tokens = msg.usage.input + msg.usage.cacheRead + msg.usage.cacheWrite;
		if (tokens <= 0) return;
		if (swapProbe && swapProbe.actual === undefined && swapProbe.epoch === ledger.epoch) {
			const measured = { ...swapProbe, actual: tokens };
			swapProbe = measured;
			record({ kind: "measured", probe: measured });
		}
		monitor(ctx, tokens);
		if (tokens < bounds(ctx).softCeilingTokens && !synthesis.busy) return;
		const active = msg.stopReason === "toolUse" || event.toolResults.length > 0 || event.continue;
		const result = boundary(ctx, event.context.contextEntries, event.context.llmMessages, tokens, active);
		if (!result) return;

		const { swap, entries } = result;
		const epoch = ledger.epoch + 1;
		ledger = { ...ledger, epoch };
		swapProbe = { epoch, before: tokens, estimated: swap.estimated, fallback: swap.fallback };
		persistLedger();
		monitor(ctx, tokens);
		// Commit the adoption notice alongside the compaction, not when the fork returns.
		return { entries: [{
			type: "compaction" as const, summary: swap.summary,
			firstKeptEntryId: swap.firstKeptId, details: { narrow: true, epoch },
		}, {
			type: "custom" as const, customType: ACTIVITY, data: adoption(swap, swapProbe, entries),
		}] };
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
			`window  soft ${formatTokens(b.softCeilingTokens)} • hard ${formatTokens(b.hardCeilingTokens)} • tail ${config.keepTail ? formatBytes(config.keepRecentBytes) : "off"} • now ${nowText}`,
			...(swapProbe ? [`swap    epoch ${swapProbe.epoch}: predicted ${formatTokens(swapProbe.estimated)} → ${swapProbe.actual !== undefined ? `actual ${formatTokens(swapProbe.actual)} (${swapErrorPct(swapProbe)! >= 0 ? "+" : ""}${swapErrorPct(swapProbe)}% error)` : "awaiting first response"}`] : []),
			...(swapProbe ? [`savings predicted ${savings(swapProbe.before, swapProbe.estimated)}` +
				(swapProbe.actual !== undefined ? ` • actual ${savings(swapProbe.before, swapProbe.actual)}` : "")] : []),
			`synthesis   same model • ${config.synthesisMaxTokens} output tokens • ${synthesis.note} • epoch ${ledger.epoch}`,
			`usage   ${readActivity(ctx.sessionManager.getBranch()).costs}`,
			`spill   ${config.spillEnabled ? "on" : "off"} • default ${formatBytes(config.spillThresholdBytes)} • read ${formatBytes(config.readSpillThresholdBytes)} • search ${formatBytes(config.searchSpillThresholdBytes)} • ${refStats.count} refs (${formatBytes(refStats.totalBytes)}) saved`,
			`stage   ${config.stageReadSlices ? "on" : "off"} • ${stage.list().length} slice(s) ${formatBytes(stage.totalBytes())}`,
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
		return `sliding window on → ${target.provider}/${target.id}`;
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
		boundary(ctx, projection.entries, convertToLlm(projection.messages), ctx.getContextUsage()?.tokens ?? 0, !ctx.isIdle(), true);
	};

	const inspectorData = (ctx: ExtensionContext): WindowInspectorData => {
		const b = bounds(ctx);
		const target = resolveTarget(ctx);
		const usage = ctx.getContextUsage();
		const s = existingStore();
		const refStats = s ? s.stats() : { count: 0, totalBytes: 0 };
		return {
			enabled: isNarrowSelected(ctx) && config.enabled,
			targetLabel: config.lastTarget ? `${config.lastTarget.provider}/${config.lastTarget.id}` : "no target",
			tokens: usage?.tokens ?? undefined,
			contextWindow: target?.contextWindow ?? ctx.model?.contextWindow ?? 0,
			softCeilingTokens: b.softCeilingTokens,
			hardCeilingTokens: b.hardCeilingTokens,
			keepRecentBytes: config.keepRecentBytes,
			keepTail: config.keepTail,
			epoch: ledger.epoch,
			synthesisMaxTokens: config.synthesisMaxTokens,
			synthesisNote: synthesis.note,
			...readActivity(ctx.sessionManager.getBranch()),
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
		description: "Sliding window: [inspect|refs|activity|synthesis|on|off|status|soft 136k|hard 180k|tail 128k|output 8192|spill on|off|stage on|off|swap]",
		getArgumentCompletions: (prefix: string) =>
			["inspect", "refs", "activity", "synthesis", "on", "off", "status", "soft ", "hard ", "tail ", "output ", "spill ", "stage ", "swap"]
				.filter((v) => v.startsWith(prefix.trim()))
				.map((v) => ({ value: v, label: v })),
		handler: async (args: string, ctx: ExtensionContext) => {
			config = loadConfig(configPath);
			const trimmed = args.trim();
			const [verb = "", ...rest] = trimmed.split(/\s+/);
			const arg = rest.join(" ");
			const say = (m: string, level: "info" | "warning" | "error" = "info") => ctx.ui.notify(m, level);

			if (verb === "" || verb === "inspect" || verb === "refs" || verb === "activity" || verb === "synthesis") {
				if (!ctx.hasUI || typeof ctx.ui.custom !== "function") {
					if (verb === "activity" || verb === "synthesis") {
						const history = readActivity(ctx.sessionManager.getBranch());
						if (verb === "synthesis") return say(history.document ?? "No completed synthesis on this branch.");
						return say([history.costs, ...history.activity].join("\n"));
					}
					return say(statusText(ctx));
				}
				const initialTab: WindowTab = verb === "" || verb === "inspect" ? "window" : verb;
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
					const bytes = parseByteInput(arg, true);
					if (bytes === undefined) return say("Usage: /window tail 128k | off (UTF-8 bytes)", "warning");
					update(ctx, bytes ? { keepRecentBytes: bytes, keepTail: true } : { keepTail: false });
					return say(statusText(ctx));
				}
				case "soft":
				case "hard":
				case "output": {
					const n = parseTokenCount(arg);
					if (!n) return say(`Usage: /window ${verb} ${verb === "output" ? "8192" : "136k"}`, "warning");
					update(ctx, verb === "soft" ? { softCeilingTokens: n } : verb === "hard" ? { hardCeilingTokens: n } : { synthesisMaxTokens: n });
					return say(statusText(ctx));
				}
				case "baton":
				case "baton-thinking":
					return say("Synthesis uses the active model and thinking level. /window output sets the token budget.");
				case "spill":
					update(ctx, { spillEnabled: bool(arg) });
					return say(`spill ${config.spillEnabled ? "on" : "off"}`);
				case "stage":
					update(ctx, { stageReadSlices: bool(arg) });
					return say(`stage ${config.stageReadSlices ? "on" : "off"}`);
				case "swap": {
					forceSwapNow(ctx);
					return say(`synthesis: ${synthesis.note}. A ready document swaps at a turn boundary.`);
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
					return say(`Unknown /window argument "${trimmed}" (expected inspect | refs | activity | synthesis | on | off | status | soft | hard | tail | output | spill | stage | swap)`, "warning");
			}
		},
	};

	pi.registerCommand("window", windowCommand);
	pi.registerCommand("narrow", {
		...windowCommand,
		description: "Alias for /window (sliding window inspector and controls)",
	});
}
