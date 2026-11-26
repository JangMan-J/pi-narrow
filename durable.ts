/**
 * pi-narrow for pi-durable: the same sliding window as the stock-pi entry, on the substrate in
 * `@earendil-works/pi-virtual-models`.
 *
 *   const narrow = narrowDurable({ target, config: { softCeilingTokens: 136_000 } });
 *   const models = withVirtualModelRouting(baseModels, { models: [narrow.virtualModel] });
 *   registry.install(narrow.extension);
 *   await harness.root(ctx, { agent: { model: narrow.selection } });
 *
 * - `ToolTask.afterTool` spills big outputs before the result commits (history only ever holds the preview + ref).
 * - `GenerationTask.beforeRequest` hands the staged read text to the virtual route as `ephemeralTail` (never persisted).
 * - `GenerationTask.beforeAgentStart` runs once per run: it starts the background prose digest at the soft ceiling and,
 *   once it is ready, commits ONE atomic `reset` of `[anchorUser0, handoff]` + kept tail. `BatonStateDoc` holds the
 *   anchor (so Anthropic's first-user billing hash never changes), the epoch and the mechanical ledger.
 * - `GenerationTask.afterResponse` records the provider-reported prompt size: the ground truth for the swap projection.
 *
 * The decision points are run starts, not mid-run turn ends; durable's own CompactionTask stays enabled as the
 * safety net for a single run that outgrows the hard ceiling.
 */
import type { Context } from "@earendil-works/chord/context";
import { copyJson, type JsonRepresentation, type JsonValue } from "@earendil-works/chord/json";
import type { Api, Message, Model, UserMessage, Usage } from "@earendil-works/pi-ai";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import {
	type BeforeAgentStartReset,
	type ContextView,
	defineExtension,
	defineTask,
	defineTool,
	GenerationTask,
	type HookApi,
	hook,
	hookTask,
	type NextTaskState,
	ToolTask,
} from "@earendil-works/pi-durable";
import { attachVirtualRequestScope, type VirtualModelDefinition } from "@earendil-works/pi-virtual-models";
import { BatonStateDoc } from "@earendil-works/pi-virtual-models/durable";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import {
	blockText,
	buildProseTranscript,
	chooseKeepFrom,
	closeDealer,
	createEmptyLedger,
	defaultArtifactsDbPath,
	EphemeralSliceStage,
	effectiveWindowBounds,
	estimateTextTokens,
	fallbackProse,
	loadConfig,
	type MechanicalLedger,
	NarrowArtifactStore,
	type NarrowConfig,
	normalizeConfig,
	type RawTurn,
	projectSwapTokens,
	recordToolResult,
	renderBatonSummary,
	resolveBatonModel,
	runBatonSynthesis,
	selectCut,
	spillToolOutput,
	type SwapProbe,
	turnFromMessages,
} from "./src/engine/index.ts";

export const NARROW_PROVIDER = "narrow";
export const NARROW_MODEL_ID = "active";

export interface NarrowDurableOptions {
	/** The physical model the virtual model wraps and swaps in place. */
	target: Model<Api>;
	/** Overrides on top of DEFAULT_CONFIG (or of `configPath` when given). */
	config?: Partial<NarrowConfig>;
	/** Read ~/.pi/agent/narrow.json-style config from here before applying `config`. */
	configPath?: string;
	/** Artifact database; default ~/.pi/agent/narrow/artifacts.sqlite. Pass ":memory:" for tests. */
	dbPath?: string;
	/** Working directory for stale-source checks of spilled reads. */
	cwd?: string;
}

interface ConvState {
	hydrated: boolean;
	ledger: MechanicalLedger;
	stage: EphemeralSliceStage;
	staged?: { firstKeptId: string | null; proseDigest: string; keptTokens: number; preparedThroughId?: string; provider: string; modelId: string; usage: Usage };
	job?: AbortController;
	/** Last provider-reported prompt size of a response from this conversation. */
	lastUsageTokens?: number;
	/** After a swap the kept tail still carries OLD usage figures; wait for a fresh response before deciding. */
	awaitingFirstResponse: boolean;
	probe?: SwapProbe;
	note: string;
}

export interface NarrowInspection {
	epoch: number;
	note: string;
	lastUsageTokens: number | undefined;
	probe: SwapProbe | undefined;
	ledger: MechanicalLedger;
	stagedSlices: number;
}

/** Strict-JSON copy as the substrate does it: undefined properties are omitted, anything unserializable throws. */
const toJson = <T>(value: T): JsonValue => copyJson(value, { omitUndefinedProperties: true }) as JsonValue;

function promptTokensOf(usage: { input: number; cacheRead: number; cacheWrite: number }): number {
	return usage.input + usage.cacheRead + usage.cacheWrite;
}

/** Newest assistant message's reported prompt size in a message list (fresh-process fallback). */
function lastReportedTokens(messages: readonly Message[]): number | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i]!;
		if (m.role === "assistant" && m.usage) {
			const t = promptTokensOf(m.usage);
			if (t > 0) return t;
		}
	}
	return undefined;
}

/** One turn per entry of the active context, never the head marker. */
function viewTurns(view: ContextView): RawTurn[] {
	const turns: RawTurn[] = [];
	view.entries.forEach((entry, i) => {
		if (view.head !== undefined && i === 0) return;
		const msgs = view.contributions[i] ?? [];
		if (msgs.length === 0) return;
		turns.push(turnFromMessages(String(entry.id), msgs, (m) => estimateMessageTokens(m as Message)));
	});
	return turns;
}

export function narrowDurable(options: NarrowDurableOptions) {
	const { target } = options;
	const config: NarrowConfig = normalizeConfig({
		...(options.configPath ? loadConfig(options.configPath) : {}),
		...options.config,
	});
	const states = new Map<string, ConvState>();
	let store: NarrowArtifactStore | undefined;
	const openStore = () => (store ??= new NarrowArtifactStore(options.dbPath ?? defaultArtifactsDbPath()));
	const bounds = () => effectiveWindowBounds(config, target.contextWindow);

	const conv = (id: string): ConvState => {
		let s = states.get(id);
		if (!s) {
			s = {
				hydrated: false,
				ledger: createEmptyLedger(),
				stage: new EphemeralSliceStage({ maxTotalBytes: config.maxStageBytes, ttlTurns: config.sliceTtlTurns }),
				awaitingFirstResponse: false,
				note: "idle",
			};
			states.set(id, s);
		}
		return s;
	};

	// ── the virtual model: same physical model, plus the staged read text as ephemeralTail ──
	const virtualModel: VirtualModelDefinition = {
		provider: NARROW_PROVIDER,
		id: NARROW_MODEL_ID,
		name: `Narrow • ${target.id}`,
		thinkingLevels: [...getSupportedThinkingLevels(target)],
		contextWindow: target.contextWindow,
		maxTokens: target.maxTokens,
		input: target.input,
		route(req) {
			const tail = (req.state as { narrowTail?: string } | undefined)?.narrowTail;
			const turn = req.purpose === "prompt" || req.purpose === "continuation" || req.purpose === "retry" || req.purpose === "subagent";
			return { model: target, thinkingLevel: req.thinkingLevel, ...(tail && turn ? { ephemeralTail: tail } : {}) };
		},
	};

	// ── persisting the swap: one HookTask commit into BatonStateDoc ──
	const BatonWriteTask = defineTask<{ epoch: number; anchor: JsonValue; summary: string; ledger: JsonValue }, { phase: "commit" }, null>({
		name: "narrow.baton-write",
		version: 1,
		initial: () => ({ phase: "commit" }),
		phases: {
			commit: async (task, runtime, ctx) => {
				await runtime.commit(async (tx): Promise<NextTaskState<{ phase: "commit" }, null>> => {
					const doc = await tx.doc(BatonStateDoc, runtime.conversationId);
					doc.epoch = task.input.epoch;
					doc.anchorUser0 = task.input.anchor as JsonRepresentation<UserMessage>;
					doc.handoffSummary = task.input.summary;
					doc.data = task.input.ledger;
					return { status: "terminal", outcome: { status: "completed", result: null } };
				}, ctx);
			},
		},
		abort: async (_t, runtime, ctx) => {
			await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx);
		},
	});

	const recallTool = defineTool({
		name: "recall",
		description:
			"Read lines or search inside a spilled tool output by its ref (shown as ref:<hash>). Use startLine/endLine for a range, or query for matching lines with context.",
		parameters: obj({
			ref: str(),
			startLine: opt(int({ minimum: 1 })),
			endLine: opt(int({ minimum: 1 })),
			query: opt(str()),
			contextLines: opt(int({ minimum: 0, maximum: 30 })),
		}),
		replay: "safe",
		async execute(args) {
			const r = openStore().recall({ ...args, ...(options.cwd ? { cwd: options.cwd } : {}) });
			return { output: [{ type: "text", text: r.text }] };
		},
	});

	const hydrate = async (c: ConvState, api: HookApi, ctx: Context) => {
		if (c.hydrated) return;
		c.hydrated = true;
		const baton = await api.snapshot(BatonStateDoc, api.conversationId, ctx);
		if (baton?.data) c.ledger = baton.data as unknown as MechanicalLedger;
		if (baton) c.ledger = { ...c.ledger, epoch: baton.epoch };
	};

	/** Background prose digest. Fire-and-forget: the run is never held for it. */
	const startBaton = (c: ConvState, api: HookApi, turns: RawTurn[], tokens: number, keepRecentTokens: number) => {
		if (c.job || c.staged) return;
		const cut = selectCut(turns, config.keepTail, keepRecentTokens);
		if (cut.aged.length === 0) return;
		const abort = new AbortController();
		c.job = abort;
		c.note = "preparing";
		const models = api.models;
		const preparedThroughId = turns.at(-1)?.id;
		const prose = buildProseTranscript(cut.aged);
		void (async () => {
			let available: readonly Model<Api>[] = [];
			try {
				available = await models.getAvailable();
			} catch {
				// resolveBatonModel falls back to the target
			}
			const resolution = resolveBatonModel(config.batonModel, config.batonThinkingLevel, target, {
				find: (p, id) => models.getModel(p, id),
				getAvailable: () => available,
			});
			if (!resolution) throw new Error("no helper model available");
			c.note = `preparing via ${resolution.model.id}`;
			const res = await runBatonSynthesis({
				model: resolution.model,
				thinkingLevel: resolution.thinkingLevel,
				maxTokens: config.batonMaxTokens,
				previousDigest: c.ledger.lastProseDigest,
				prose,
				signal: abort.signal,
				complete: (model, context, opts) => {
					const now = Date.now();
					return models.completeSimple(
						model,
						{
							messages: [
								{ role: "system", content: context.systemPrompt, timestamp: now },
								...context.messages.map((m) => ({ role: "user" as const, content: m.content, timestamp: m.timestamp })),
							],
						},
						{ ...opts, cacheRetention: "none" },
					);
				},
			});
			if (abort.signal.aborted) return;
			c.staged = {
				firstKeptId: cut.firstKeptId,
				proseDigest: res.proseDigest,
				keptTokens: cut.keptTokens,
				...(preparedThroughId ? { preparedThroughId } : {}),
				provider: res.model.provider,
				modelId: res.model.id,
				usage: res.usage,
			};
			c.note = `ready (${res.durationMs}ms, ${res.model.id}, prepared at ${tokens})`;
		})()
			.catch((err) => {
				if (!abort.signal.aborted) c.note = `helper failed: ${err instanceof Error ? err.message : String(err)}`;
			})
			.finally(() => {
				if (c.job === abort) c.job = undefined;
			});
	};

	/** Predicted prompt size of the first request after keeping from `keepFrom`: same model, one tokenizer. */
	const projectPostSwap = (view: ContextView, tokens: number, keepFrom: string | null, summary: string, anchor: Message): number => {
		const lastUserIdx = view.entries.findLastIndex((e, i) => !(view.head !== undefined && i === 0) && (view.contributions[i] ?? []).some((m) => m.role === "user"));
		const keptAt = keepFrom === null ? lastUserIdx : view.entries.findIndex((e) => String(e.id) === keepFrom);
		const boundary = keptAt < 0 ? view.entries.length : keptAt;
		const lastAssistantIdx = view.entries.findLastIndex((_e, i) => (view.contributions[i] ?? []).some((m) => m.role === "assistant"));
		const split = lastAssistantIdx < 0 ? view.entries.length : lastAssistantIdx;
		let estimatedPrompt = 0;
		let estimatedDropped = 0;
		let estimatedTrailing = 0;
		view.contributions.forEach((msgs, i) => {
			for (const m of msgs) {
				const t = estimateMessageTokens(m);
				const dropped = i < boundary && m.role !== "system";
				if (i < split) {
					estimatedPrompt += t;
					if (dropped) estimatedDropped += t;
				} else if (!dropped) {
					estimatedTrailing += t;
				}
			}
		});
		// anchorUser0 is re-emitted at the head of the reset, so it is dropped from the history but still in context.
		return projectSwapTokens({
			reportedTokens: tokens,
			estimatedPrompt,
			estimatedDropped,
			estimatedTrailing,
			summaryTokens: estimateTextTokens(summary),
			estimatedAdded: estimateMessageTokens(anchor),
		});
	};

	const extension = defineExtension({
		name: "pi-narrow",
		tools: [recallTool],
		tasks: [BatonWriteTask],
		hooks: [
			hook(ToolTask, {
				afterTool: async (call, result, api) => {
					if (!config.enabled) return undefined;
					const c = conv(String(api.conversationId));
					const args = (call.arguments ?? {}) as Record<string, unknown>;
					const raw = blockText(result.output);
					const path = typeof args.path === "string" ? args.path : undefined;
					const isError = result.isError === true;
					if ((call.name === "edit" || call.name === "write") && !isError && path) c.stage.evict(path, options.cwd);

					const spill = spillToolOutput({
						toolName: call.name,
						input: args,
						rawText: raw,
						isError,
						...(options.cwd ? { cwd: options.cwd } : {}),
						config,
						store: openStore,
						stage: c.stage,
					});
					c.ledger = recordToolResult(c.ledger, call.name, args, {
						isError,
						...(spill ? { spilled: spill.meta } : {}),
						...(isError ? { errorText: raw } : {}),
					});
					if (!spill) return undefined;
					const prior = result.details && typeof result.details === "object" && !Array.isArray(result.details) ? result.details : {};
					return {
						...result,
						output: [{ type: "text", text: spill.previewText }],
						details: { ...prior, narrow: { ref: spill.meta.ref, bytes: spill.meta.byteLen, lines: spill.meta.lineCount } },
					};
				},
			}),
			hook(GenerationTask, {
				beforeRequest: async ({ messages }, api) => {
					const c = conv(String(api.conversationId));
					const tail = config.stageReadSlices ? c.stage.render() : undefined;
					return tail ? attachVirtualRequestScope({ messages }, { state: { narrowTail: tail } }) : undefined;
				},

				afterResponse: async (message, api) => {
					if (message.provider === NARROW_PROVIDER || message.stopReason === "error" || message.stopReason === "aborted") return;
					const c = conv(String(api.conversationId));
					const tokens = promptTokensOf(message.usage);
					if (tokens <= 0) return;
					c.lastUsageTokens = tokens;
					c.stage.advanceTurn();
					c.ledger = { ...c.ledger, turnCount: c.ledger.turnCount + 1 };
					// First response after a swap: its reported prompt size is the real post-swap context use.
					if (c.awaitingFirstResponse) {
						c.awaitingFirstResponse = false;
						if (c.probe && c.probe.actual === undefined) c.probe = { ...c.probe, actual: tokens };
					}
				},

				beforeAgentStart: async (event, api, ctx): Promise<{ reset: BeforeAgentStartReset; tasks: ReturnType<typeof hookTask>[]; sidecarUsage?: { kind: string; provider: string; modelId: string; usage: Usage }[] } | undefined> => {
					if (!config.enabled) return undefined;
					const c = conv(String(api.conversationId));
					await hydrate(c, api, ctx);
					if (c.awaitingFirstResponse) return undefined;
					const view = event.view;
					const tokens = c.lastUsageTokens ?? lastReportedTokens(view.messages);
					if (!tokens) return undefined;

					const { softCeilingTokens, hardCeilingTokens, keepRecentTokens } = bounds();
					const turns = viewTurns(view);

					const keptTokensFrom = (keepFrom: string | null) => {
						if (keepFrom === null) return 0;
						const at = turns.findIndex((t) => t.id === keepFrom);
						return at < 0 ? 0 : turns.slice(at).reduce((n, t) => n + t.estimatedTokens, 0);
					};

					const swap = async (opts: { keepFrom: string | null; proseDigest: string; fallback: boolean; sidecar?: Usage; provider?: string; modelId?: string }) => {
						const epoch = c.ledger.epoch + 1;
						const baton = await api.snapshot(BatonStateDoc, api.conversationId, ctx);
						const anchor =
							(baton?.anchorUser0 as unknown as UserMessage | undefined) ?? (view.messages.find((m) => m.role === "user") as UserMessage | undefined);
						if (!anchor) return undefined;
						const summary = renderBatonSummary({
							ledger: c.ledger,
							proseDigest: opts.proseDigest,
							epoch,
							tokensBefore: tokens,
							keptTokens: keptTokensFrom(opts.keepFrom),
							fallback: opts.fallback,
						});
						const keepEntry = opts.keepFrom === null ? undefined : view.entries.find((e) => String(e.id) === opts.keepFrom);
						const handoff: UserMessage = { role: "user", content: summary, timestamp: api.now() };
						c.job?.abort();
						c.job = undefined;
						c.ledger = { ...c.ledger, epoch, lastProseDigest: opts.proseDigest };
						c.probe = { epoch, estimated: projectPostSwap(view, tokens, opts.keepFrom, summary, anchor) };
						c.awaitingFirstResponse = true;
						c.lastUsageTokens = undefined;
						c.staged = undefined;
						c.note = opts.fallback ? `burst fallback epoch ${epoch}` : `swapped epoch ${epoch}`;
						return {
							reset: {
								// Omitted head: durable keeps the run's opening input; set head to keep a verbatim tail.
								...(keepEntry ? { head: keepEntry.id } : {}),
								model: [anchor, handoff],
								data: { narrow: true, epoch },
							},
							tasks: [hookTask(BatonWriteTask, { epoch, anchor: toJson(anchor), summary, ledger: toJson(c.ledger) })],
							...(opts.sidecar && opts.provider && opts.modelId
								? { sidecarUsage: [{ kind: "baton", provider: opts.provider, modelId: opts.modelId, usage: opts.sidecar }] }
								: {}),
						};
					};

					const staged = c.staged;
					if (staged && tokens >= softCeilingTokens && (staged.firstKeptId === null || turns.some((t) => t.id === staged.firstKeptId))) {
						// A run start is never mid-run; the new input is already placed after the prepared range.
						const keepFrom = chooseKeepFrom({
							stagedFirstKeptId: staged.firstKeptId,
							...(staged.preparedThroughId ? { preparedThroughId: staged.preparedThroughId } : {}),
							turns,
							midRun: false,
						});
						return swap({ keepFrom, proseDigest: staged.proseDigest, fallback: false, sidecar: staged.usage, provider: staged.provider, modelId: staged.modelId });
					}

					if (tokens >= hardCeilingTokens) {
						const cut = selectCut(turns, config.keepTail, keepRecentTokens);
						const keepFrom = chooseKeepFrom({ stagedFirstKeptId: cut.firstKeptId, turns, midRun: false });
						const users = turns.filter((t) => t.role === "user").map((t) => t.text);
						return swap({ keepFrom, proseDigest: fallbackProse(c.ledger, users), fallback: true });
					}

					if (tokens >= softCeilingTokens) startBaton(c, api, turns, tokens, keepRecentTokens);
					return undefined;
				},
			}),
		],
	});

	return {
		extension,
		virtualModel,
		selection: { provider: NARROW_PROVIDER, modelId: NARROW_MODEL_ID },
		config,
		/** Jing: call when a Dealer's Receipt seals so its familiarity slot drops to zero bytes on the next swap. */
		sealDealer(conversationId: unknown, dealerId: string) {
			const c = conv(String(conversationId));
			c.ledger = closeDealer(c.ledger, dealerId);
		},
		/** Window state of one conversation: epoch, helper status, last swap prediction vs actual, ledger. */
		inspect(conversationId: unknown): NarrowInspection {
			const c = conv(String(conversationId));
			return {
				epoch: c.ledger.epoch,
				note: c.note,
				lastUsageTokens: c.lastUsageTokens,
				probe: c.probe,
				ledger: c.ledger,
				stagedSlices: c.stage.list().length,
			};
		},
		close() {
			for (const c of states.values()) c.job?.abort();
			store?.close();
			store = undefined;
		},
	};
}
