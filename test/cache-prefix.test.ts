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
import { expect, it, vi } from "vitest";
import piNarrow from "../index.ts";
import { buildBatonPrompts, runBatonSynthesis, type CompleteFn } from "../src/engine/index.ts";

it("keeps the provider request prefix across /narrow on and off, including a spilled read", async ({ onTestFinished }) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-narrow-prefix-"));
	vi.stubEnv("HOME", dir);
	vi.stubEnv("PI_CODING_AGENT_DIR", dir);
	vi.stubEnv("PI_OFFLINE", "1");
	onTestFinished(() => {
		vi.unstubAllEnvs();
		rmSync(dir, { recursive: true, force: true });
	});
	writeFileSync(join(dir, "narrow.json"), JSON.stringify({ sliceTtlTurns: 1 }));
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

it("keeps native Anthropic caching on the conversation and off the standalone baton request", async () => {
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
	const message = { role: "user" as const, content: "Continue the conversation", timestamp: 1 };
	await completeSimple(model, { systemPrompt: "Ordinary instructions", messages: [message] }, transport);

	const prose = "The user wants to keep the existing layout.";
	await expect(runBatonSynthesis({ model, thinkingLevel: "off", maxTokens: 1200, prose, complete: send }))
		.rejects.toThrow("Captured locally");

	expect(bodies).toHaveLength(2);
	const breakpoint = { type: "ephemeral" };
	expect(JSON.parse(bodies[0])).toMatchObject({
		system: [{ text: "Ordinary instructions", cache_control: breakpoint }],
		messages: [{ content: [{ text: message.content, cache_control: breakpoint }] }],
	});
	const { systemPrompt, userPrompt } = buildBatonPrompts(undefined, prose);
	const helper = JSON.parse(bodies[1]);
	expect(helper.system).toEqual([{ type: "text", text: systemPrompt }]);
	expect(contentText(helper.messages[0].content)).toBe(userPrompt);
	expect(bodies[1]).not.toMatch(/"cache_control"\s*:/);
});
