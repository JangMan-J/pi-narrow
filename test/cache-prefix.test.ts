import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	contentText,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	getCurrentTools,
	InMemoryCredentialStore,
	InMemoryModelsStore,
	type FauxResponseFactory,
	type Message,
} from "@earendil-works/pi-ai";
import { completeSimple } from "@earendil-works/pi-ai/compat";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { expect, it, onTestFinished, vi } from "vitest";
import piNarrow, { CHECKPOINT_GUIDELINE } from "../index.ts";
import { createEmptyLedger, DEFAULT_CONFIG, SynthesisWindow, type CompleteFn } from "../src/engine/index.ts";

async function fixture(settingsPatch: object = {}) {
	const dir = mkdtempSync(join(tmpdir(), "pi-narrow-prefix-"));
	vi.stubEnv("HOME", dir);
	vi.stubEnv("PI_CODING_AGENT_DIR", dir);
	vi.stubEnv("PI_OFFLINE", "1");
	onTestFinished(() => {
		vi.unstubAllEnvs();
		rmSync(dir, { recursive: true, force: true });
	});
	writeFileSync(join(dir, "narrow.json"), JSON.stringify({ sliceTtlTurns: 1, ...settingsPatch }));
	const marker = "middle of the source fixture";
	const lines = Array.from({ length: 500 }, (_, i) => `line ${i}: this line is deliberately long enough to spill`);
	lines[239] = marker;
	writeFileSync(join(dir, "fixture.txt"), lines.join("\n"));

	const faux = fauxProvider();
	const credentials = new InMemoryCredentialStore();
	await credentials.modify(faux.provider.id, async () => ({ type: "api_key", key: "fixture-key" }));
	const runtime = await ModelRuntime.create({
		credentials,
		modelsStore: new InMemoryModelsStore(),
		modelsPath: null,
		allowModelNetwork: false,
	});
	runtime.registerNativeProvider(faux.provider);
	await runtime.refresh({ allowNetwork: false });
	const settings = SettingsManager.inMemory();
	const loader = new DefaultResourceLoader({
		cwd: dir, agentDir: dir, settingsManager: settings,
		noExtensions: true, extensionFactories: [piNarrow],
	});
	await loader.reload();
	const { session } = await createAgentSession({
		cwd: dir, agentDir: dir, resourceLoader: loader, settingsManager: settings,
		sessionManager: SessionManager.inMemory(dir),
		model: faux.getModel(), modelRuntime: runtime,
	});
	onTestFinished(async () => {
		await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();
	});

	return { session, faux, marker };
}

it("keeps the provider request prefix across /narrow on and off, including a spilled read", async () => {
	const { session, faux, marker } = await fixture();
	const requests: { model: string; provider: string; sessionId?: string; messages: Message[] }[] = [];
	const replies = [
		fauxAssistantMessage("ready"),
		fauxAssistantMessage(fauxToolCall("read", { path: "fixture.txt" }), { stopReason: "toolUse" }),
		fauxAssistantMessage("read complete"),
		fauxAssistantMessage("done"),
	];
	faux.setResponses(
		replies.map((reply): FauxResponseFactory => (context, options, _state, model) => {
			requests.push({
				model: model.id, provider: model.provider, sessionId: options?.sessionId,
				messages: structuredClone(context.messages),
			});
			return reply;
		}),
	);

	await session.prompt("Start the example.");
	await session.prompt("/narrow on");
	expect(session.model?.provider).toBe("narrow");
	await session.prompt("Read fixture.txt.");
	await session.prompt("/narrow off");
	expect(session.model?.provider).toBe(faux.provider.id);
	await session.prompt("Finish the example.");

	expect(requests).toHaveLength(4);
	const [before, enabled, continuation, disabled] = requests;
	for (const request of requests) {
		expect(request).toMatchObject({ model: faux.getModel().id, provider: faux.provider.id, sessionId: session.sessionId });
		expect(getCurrentTools(request.messages)).toEqual(getCurrentTools(before.messages));
	}
	expect(getCurrentTools(before.messages).map((tool) => tool.name)).toEqual(expect.arrayContaining(["read", "recall"]));
	expect(enabled.messages.slice(0, before.messages.length)).toEqual(before.messages);
	expect(continuation.messages.slice(0, enabled.messages.length)).toEqual(enabled.messages);
	expect(continuation.messages.at(-1)).toMatchObject({ role: "user", content: expect.stringContaining(marker) });
	const durableHistory = continuation.messages.slice(0, -1);
	const preview = contentText(durableHistory.find((message) => message.role === "toolResult")?.content ?? []);
	expect(preview).toContain("ref:");
	expect(preview).not.toContain(marker);
	expect(disabled.messages.slice(0, durableHistory.length)).toEqual(durableHistory);
	expect(disabled.messages[durableHistory.length]).toMatchObject({ role: "assistant" });
});

it("sends the same prefix on the fork, then recalls a spill from the compacted session", async () => {
	const { session, faux, marker } = await fixture({
		softCeilingTokens: 16000, hardCeilingTokens: 80000, keepRecentTokens: 256,
	});
	const foreground: Message[][] = [];
	const forks: Message[][] = [];
	const release = Promise.withResolvers<void>();
	let ref = "";
	const respond: FauxResponseFactory = async ({ messages }, options) => {
		if (options?.disableContinuation) {
			forks.push(structuredClone(messages));
			await release.promise;
			return fauxAssistantMessage("A compact document.");
		}
		foreground.push(structuredClone(messages));
		switch (foreground.length) {
			case 1: return fauxAssistantMessage("ready");
			case 2: return fauxAssistantMessage(fauxToolCall("read", { path: "fixture.txt" }), { stopReason: "toolUse" });
			case 3: {
				const preview = contentText(messages.find(m => m.role === "toolResult")!.content);
				ref = preview.match(/ref:([a-f0-9]+)/)![1]!;
				return fauxAssistantMessage("read complete");
			}
			case 5: return fauxAssistantMessage(fauxToolCall("recall", { ref, startLine: 240, endLine: 240 }), { stopReason: "toolUse" });
			default: return fauxAssistantMessage("done");
		}
	};
	faux.setResponses(Array(10).fill(respond));
	const id = session.sessionId;
	await session.prompt("/narrow on");
	await session.prompt("Original intent " + "x".repeat(48_000));
	await session.prompt("Read the file " + "y".repeat(30_000));
	expect(JSON.stringify(foreground[0])).toContain(CHECKPOINT_GUIDELINE);
	expect(forks).toHaveLength(1);
	expect(forks[0]!.slice(0, -1)).toEqual(foreground[2]!.slice(0, -1));
	expect(getCurrentTools(forks[0]!)).toEqual(getCurrentTools(foreground[1]!));
	expect(JSON.stringify(forks[0])).not.toContain(marker);
	release.resolve();
	await new Promise<void>(resolve => setImmediate(resolve));
	await session.prompt("Correction: use the staged data instead.");
	await session.prompt("Recall the marker.");
	expect(session.sessionId).toBe(id);
	const adopted = JSON.stringify(foreground[4]);
	expect(adopted).toContain("A compact document.");
	expect(adopted).toContain("ref:" + ref);
	expect(adopted).not.toContain("Original intent");
	expect(adopted).not.toContain("narrow_working_slice");
	expect(adopted.match(/Correction: use/g)).toHaveLength(1);
	expect(contentText(foreground[5]!.at(-1)!.content)).toContain(marker);
	expect(JSON.stringify(session.sessionManager.getBranch())).not.toContain("Write the handoff");
	expect(session.sessionManager.getBranch().filter(e => e.type === "compaction")).toHaveLength(1);
	const events = session.sessionManager.getBranch().filter(e => e.type === "custom" && e.customType === "pi-narrow.activity");
	expect(events.map(e => e.type === "custom" && (e.data as { kind: string }).kind))
		.toEqual(["started", "ready", "adopted", "measured"]);
	const projection = session.sessionManager.buildSessionProjection();
	expect(projection.entries.filter(e => events.includes(e.sourceEntry)).flatMap(e => e.messages)).toEqual([]);
	expect(JSON.stringify([...foreground, ...forks])).not.toContain("pi-narrow.activity");
	expect(JSON.stringify(foreground)).not.toMatch(/Synthesis started|Window replaced|awaiting boundary/i);
});

it("keeps the native Anthropic system and cache settings on the isolated fork", async () => {
	const dir = mkdtempSync(join(tmpdir(), "narrow-anthropic-"));
	vi.stubEnv("PI_CODING_AGENT_DIR", dir);
	onTestFinished(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });
	const model = getBuiltinModel("anthropic", "claude-sonnet-4-6");
	const bodies: string[] = [];
	const capture: typeof fetch = async (input, init) => {
		bodies.push(await new Request(input, init).text());
		// A local rejection ends the request after the SDK has serialized it.
		return Response.json(
			{ type: "error", error: { type: "invalid_request_error", message: "Captured locally" } },
			{ status: 400 },
		);
	};
	const transport = { apiKey: "local-fixture", env: {}, fetch: capture };
	const send: CompleteFn = (target, context, options) => completeSimple(target, context, { ...options, ...transport });
	const messages: Message[] = [
		{ role: "system", content: "Ordinary instructions", timestamp: 1 },
		{ role: "user", content: "Continue the conversation ".repeat(2800), timestamp: 2 },
		fauxAssistantMessage("Last answer"),
	];
	await completeSimple(model, { messages }, transport);
	const window = new SynthesisWindow();
	const finished = Promise.withResolvers<void>();
	window.boundary({
		model, tokens: 18_200, active: false, config: { ...DEFAULT_CONFIG, softCeilingTokens: 16_000, keepTail: false },
		ledger: createEmptyLedger(), messages, entries: messages.map((m, i) => ({ id: String(i), messages: [m] })),
		estimate: m => contentText(m.content).length / 4, replacementTokens: () => 0,
		complete: send, recordUsage: () => finished.resolve(),
	});
	expect(window.busy, window.note).toBe(true);
	await finished.promise;
	expect(bodies).toHaveLength(2);
	const [foreground, fork] = bodies.map(body => JSON.parse(body));
	expect(fork.system).toEqual(foreground.system);
	expect(fork.system[0].cache_control).toEqual({ type: "ephemeral" });
	expect(contentText(fork.messages[0].content)).toBe(messages[1]!.content);
	expect(fork.messages.at(-1).content.at(-1)).toMatchObject({
		text: expect.stringContaining("Write the handoff"), cache_control: { type: "ephemeral" },
	});
});
