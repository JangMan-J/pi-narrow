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
 * - `GenerationTask.beforeAgentStart` starts synthesis or adopts a ready document by an anchored reset.
 * - `GenerationTask.afterResponse` records the provider-reported prompt size: the ground truth for the swap projection.
 *
 * The decision points are run starts, not mid-run turn ends; durable's own CompactionTask stays enabled as the
 * safety net for a single run that outgrows the hard ceiling.
 */
import type { Context } from "@earendil-works/chord/context";
import { copyJson, type JsonRepresentation, type JsonValue } from "@earendil-works/chord/json";
import type { Api, Message, Model, UserMessage } from "@earendil-works/pi-ai";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import {
	AgentDoc,
	type BeforeAgentStartResult,
	type ContextEdit,
	type ContextView,
	type ConversationStreamOptions,
	defineExtension,
	defineTask,
	defineTool,
	GenerationTask,
	type HookApi,
	hook,
	hookTask,
	type ModelRef,
	type NextTaskState,
	ToolTask,
	ProviderDoc,
} from "@earendil-works/pi-durable";
import { attachVirtualRequestScope, type VirtualModelDefinition } from "@earendil-works/pi-virtual-models";
import { BatonStateDoc } from "@earendil-works/pi-virtual-models/durable";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import { markFirstUserCacheBreakpoint } from "./src/anthropic-cache.ts";
import {
	blockText,
	closeDealer,
	type ConfigInput,
	createEmptyLedger,
	defaultArtifactsDbPath,
	EphemeralSliceStage,
	effectiveWindowBounds,
	loadConfig,
	type MechanicalLedger,
	NarrowArtifactStore,
	normalizeConfig,
	recordToolResult,
	spillToolOutput,
	supportsEphemeralStaging,
	type SwapProbe,
	SynthesisWindow,
} from "./src/engine/index.ts";

export const NARROW_PROVIDER = "narrow";
export const NARROW_MODEL_ID = "active";

export interface NarrowDurableOptions {
	/** The physical model the virtual model wraps and swaps in place. */
	target: Model<Api>;
	/** Overrides on top of DEFAULT_CONFIG (or of `configPath` when given). */
	config?: ConfigInput;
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
	synthesis: SynthesisWindow;
	citedRefs: Set<string>;
	streamOptions?: ConversationStreamOptions;
	pendingUsage?: BeforeAgentStartResult["sidecarUsage"];
	/** Last provider-reported prompt size of a response from this conversation. */
	lastUsageTokens?: number;
	/** After a swap the kept tail still carries OLD usage figures; wait for a fresh response before deciding. */
	awaitingFirstResponse: boolean;
	probe?: SwapProbe;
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

/** Durable resets (unlike Pi's session projection) replay retained blocks as-is.
 * Edit the reset's projection only, leaving signed history on the old branch. */
function replayEdits(view: ContextView, firstKeptId: string | null): ContextEdit[] {
	const start = view.entries.findIndex(e => String(e.id) === firstKeptId);
	const edits: ContextEdit[] = [];
	if (start < 0) return edits;
	for (let i = start; i < view.entries.length; i++) {
		const original = view.contributions[i]!;
		if (!original.some(m => m.role === "assistant" && m.content.some(b => b.type === "thinking"))) continue;
		const messages: Message[] = [];
		for (const m of original) {
			if (m.role !== "assistant") messages.push(m);
			else {
				const content = m.content.filter(block => block.type !== "thinking");
				if (content.length) messages.push({ ...m, content });
			}
		}
		const target = view.entries[i]!.id;
		edits.push(messages.length ? { target, action: "replace", messages } : { target, action: "omit" });
	}
	return edits;
}

function usesAnchorBreakpoint(model: Model<Api>): boolean {
	return model.provider === "anthropic" && model.api === "anthropic-messages"
		&& URL.parse(model.baseUrl)?.origin === "https://api.anthropic.com";
}

export function narrowDurable(options: NarrowDurableOptions) {
	const { target } = options;
	if (target.api === "pi-virtual") throw new Error("pi-narrow: use a physical target");
	const config = normalizeConfig({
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
				synthesis: new SynthesisWindow(),
				citedRefs: new Set(),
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
			const canStage = supportsEphemeralStaging(target);
			return { model: target, thinkingLevel: req.thinkingLevel, ...(tail && turn && canStage ? { ephemeralTail: tail } : {}) };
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
		const baton = await api.snapshot(BatonStateDoc, api.conversationId, ctx);
		if (c.hydrated) return;
		if (baton?.data) c.ledger = baton.data as unknown as MechanicalLedger;
		if (baton) c.ledger = { ...c.ledger, epoch: baton.epoch };
		c.hydrated = true;
	};

	const selectedState = async (api: HookApi, ctx: Context, model: ModelRef | undefined) => {
		const id = String(api.conversationId);
		if (config.enabled && model?.provider === NARROW_PROVIDER && model.modelId === NARROW_MODEL_ID) {
			const c = conv(id);
			await hydrate(c, api, ctx);
			return c;
		}
		// A switch releases work prepared against the previous selection, including pending exact read text.
		const c = states.get(id);
		if (c) {
			c.synthesis.cancel("inactive");
			c.stage.clear();
			c.lastUsageTokens = undefined;
			c.streamOptions = undefined;
			c.awaitingFirstResponse = false;
		}
		return undefined;
	};

	// Tool and response hooks see the physical output. AgentDoc carries the selected virtual model across restarts.
	const currentState = async (api: HookApi, ctx: Context) =>
		selectedState(api, ctx, config.enabled ? (await api.snapshot(AgentDoc, api.conversationId, ctx))?.model : undefined);

	const extension = defineExtension({
		name: "pi-narrow",
		tools: [recallTool],
		tasks: [BatonWriteTask],
		hooks: [
			hook(ToolTask, {
				afterTool: async (call, result, api, ctx) => {
					const c = await currentState(api, ctx);
					if (!c) return undefined;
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
						model: target,
						protect: c.citedRefs,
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
				beforeRequest: async ({ messages, streamOptions }, api, ctx) => {
					const c = await currentState(api, ctx);
					if (!c) return undefined;
					c.streamOptions = streamOptions;
					c.citedRefs = new Set();
					for (const m of messages) {
						const text = blockText(m.content);
						for (const match of text.matchAll(/\bref:([0-9a-f]{8,})\b/gi)) c.citedRefs.add(match[1]!.toLowerCase());
					}
					const tail = supportsEphemeralStaging(target) ? c.stage.render() : undefined;
					return tail ? attachVirtualRequestScope({ messages }, { state: { narrowTail: tail } }) : undefined;
				},

				beforeProviderRequest: async ({ model, payload }, api, ctx) => {
					if (!config.enabled || !usesAnchorBreakpoint(model)) return undefined;
					if (!(await currentState(api, ctx))) return undefined;
					const marked = markFirstUserCacheBreakpoint(payload);
					return marked === payload ? undefined : { payload: marked };
				},

				afterResponse: async (message, api, ctx) => {
					if (message.provider === NARROW_PROVIDER || message.stopReason === "error" || message.stopReason === "aborted") return;
					const c = await currentState(api, ctx);
					if (!c) return;
					c.stage.advanceTurn();
					c.ledger = { ...c.ledger, turnCount: c.ledger.turnCount + 1 };
					const tokens = promptTokensOf(message.usage);
					if (tokens <= 0) return;
					c.lastUsageTokens = tokens;
					// First response after a swap: its reported prompt size is the real post-swap context use.
					if (c.awaitingFirstResponse) {
						c.awaitingFirstResponse = false;
						if (c.probe && c.probe.actual === undefined) c.probe = { ...c.probe, actual: tokens };
					}
				},

				beforeAgentStart: async (event, api, ctx): Promise<BeforeAgentStartResult | undefined> => {
					const c = await selectedState(api, ctx, event.agent.model);
					const view = event.view;
					const tokens = c && !c.awaitingFirstResponse ? c.lastUsageTokens ?? lastReportedTokens(view.messages) : undefined;
					const eligible = c && !c.awaitingFirstResponse && tokens && (tokens >= bounds().softCeilingTokens || c.synthesis.busy);
					const [baton, provider] = eligible ? await Promise.all([
						api.snapshot(BatonStateDoc, api.conversationId, ctx),
						api.snapshot(ProviderDoc, api.conversationId, ctx),
					]) : [];
					// A completed fork is billable even when the selection or branch changes.
					const prior = states.get(String(api.conversationId));
					const receipt = prior?.pendingUsage ? { sidecarUsage: prior.pendingUsage } : undefined;
					if (prior) prior.pendingUsage = undefined;
					if (!eligible || !tokens || !c) return receipt;
					const anchor = (baton?.anchorUser0 as unknown as UserMessage | undefined) ?? view.messages.find(m => m.role === "user");
					if (!anchor) {
						c.synthesis.cancel();
						return receipt;
					}
					const entries = view.entries.map((entry, i) => ({
						id: String(entry.id), head: entry.id === view.head?.id, messages: view.contributions[i]!,
					})).filter(e => e.head || e.messages.length > 0);
					const swap = c.synthesis.boundary({
						config, model: target, entries, messages: view.messages, tokens, active: true, ledger: c.ledger,
						previous: view.head ? blockText(view.contributions[0]?.at(-1)?.content) : undefined,
						thinkingLevel: event.agent.thinkingLevel,
						options: {
							...c.streamOptions, sessionId: provider?.sessionId,
							...(usesAnchorBreakpoint(target) ? { onPayload: markFirstUserCacheBreakpoint } : {}),
						},
						ephemeral: supportsEphemeralStaging(target) ? c.stage.render() : undefined,
						estimate: estimateMessageTokens,
						replacementTokens: summary => estimateMessageTokens(anchor) +
							estimateMessageTokens({ role: "user", content: summary, timestamp: api.now() }),
						complete: (model, context, opts) => api.models.completeSimple(model, context, opts),
						recordUsage: usage => {
							c.pendingUsage = [{ kind: "baton", provider: target.provider, modelId: target.id, usage }];
						},
					});
					if (!swap) return receipt;

					const epoch = c.ledger.epoch + 1;
					const head = view.entries.find(e => String(e.id) === swap.firstKeptId)?.id;
					const handoff: UserMessage = { role: "user", content: swap.summary, timestamp: api.now() };
					c.ledger = { ...c.ledger, epoch };
					c.probe = { epoch, estimated: swap.estimated };
					c.awaitingFirstResponse = true;
					c.lastUsageTokens = undefined;
					return {
						reset: { head, model: [anchor, handoff], data: { narrow: true, epoch } },
						edits: replayEdits(view, swap.firstKeptId),
						tasks: [hookTask(BatonWriteTask, { epoch, anchor: toJson(anchor), summary: swap.summary, ledger: toJson(c.ledger) })],
						...receipt,
					};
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
		/** Window state of one conversation: epoch, synthesis status, last swap prediction vs actual, ledger. */
		inspect(conversationId: unknown): NarrowInspection {
			const c = conv(String(conversationId));
			return {
				epoch: c.ledger.epoch,
				note: c.synthesis.note,
				lastUsageTokens: c.lastUsageTokens,
				probe: c.probe,
				ledger: c.ledger,
				stagedSlices: c.stage.list().length,
			};
		},
		close() {
			for (const c of states.values()) c.synthesis.cancel();
			store?.close();
			store = undefined;
		},
	};
}
