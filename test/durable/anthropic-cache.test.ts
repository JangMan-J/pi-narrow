import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { createRegistry, defineExtension, GenerationTask, Harness, hook, MemoryStorage, section, type UserInput } from "@earendil-works/pi-durable";
import { withVirtualModelRouting } from "@earendil-works/pi-virtual-models";
import { expect, it, onTestFinished, vi } from "vitest";
import { narrowDurable } from "../../durable.ts";
import { markFirstUserCacheBreakpoint } from "../../src/anthropic-cache.ts";

type Block = { type: string; text?: string; cache_control?: { type: string; ttl?: string } };
type Body = {
	messages: { role: string; content: string | Block[] }[];
	thread?: { type: string };
};
const blocks = (message: Body["messages"][number]): Block[] =>
	typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;

function reply(id: number, inputTokens: number, answer: string) {
	const events = [
		{ type: "message_start", message: { id: `msg_${id}`, usage: { input_tokens: inputTokens, output_tokens: 0 } } },
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: answer } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: Math.ceil(answer.length / 4) } },
		{ type: "message_stop" },
	];
	return new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

it.each(["narrow", "disabled", "physical"])("handles the native Anthropic first-user breakpoint in %s mode", async (mode) => {
	const full: Body[] = [];
	const sent: Body[] = [];
	const agedAnswer = "older output ".repeat(10_000);
	const retainedAnswer = "recent detail ".repeat(1_300);
	const answers = ["ok", agedAnswer, retainedAnswer, "ok"];
	vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
		const request = new Request(input, init);
		expect(new URL(request.url).origin).toBe("https://api.anthropic.com");
		sent.push(await request.json() as Body);
		return reply(sent.length, sent.length === 3 ? 31_000 : 4_000, answers[sent.length - 1]!);
	});
	onTestFinished(() => { vi.unstubAllGlobals(); });
	const credentials = new InMemoryCredentialStore();
	await credentials.modify("anthropic", async () => ({ type: "api_key", key: "offline-fixture" }));
	const models = createModels({ credentials });
	models.setProvider(anthropicProvider());
	const target = models.getModel("anthropic", "claude-opus-4-8")!;
	const narrow = narrowDurable({ target, dbPath: ":memory:", config: {
		enabled: mode !== "disabled", keepTail: true, softCeilingTokens: 16_000, hardCeilingTokens: 28_000, keepRecentTokens: 4_000,
	} });
	const registry = createRegistry();
	registry.install(narrow.extension);
	registry.install(defineExtension({
		name: "observe-request", sections: [section("rules", () => "Stable instructions")],
		hooks: [hook(GenerationTask, { beforeProviderRequest: ({ payload }) => { full.push(payload as Body); } })],
	}));
	const harness = await Harness.open(new MemoryStorage(), { models: withVirtualModelRouting(models, { models: [narrow.virtualModel] }), registry }, ctx);
	harness.resume();
	try {
		const model = mode === "physical" ? { provider: target.provider, modelId: target.id } : narrow.selection;
		const root = await harness.root(ctx, { agent: { model } });
		const send = async (content: UserInput) => {
			await (await root.submit({ type: "input", content }, ctx)).wait(ctx);
			await root.waitForIdle(ctx);
		};
		const firstPart = { type: "text" as const, text: "Stable opening instructions. ".repeat(1_200) };
		const recent = Array.from({ length: 25 }, (_, i) => ({ type: "text" as const, text: `retained block ${i}` }));
		await send([firstPart, { type: "text", text: "Stable anchor." }]);
		await send("Analyze the old material."); // its large answer takes the following prompt above the hard ceiling
		await send(recent);
		const first = blocks(sent[0]!.messages[0]!);
		expect(first).toEqual([firstPart, { type: "text", text: "Stable anchor.", cache_control: { type: "ephemeral" } }]);
		const long = full[2]!.messages;
		expect(long.flatMap(blocks).length - first.length).toBeGreaterThan(20);
		expect(blocks(long.at(-1)!).at(-1)?.cache_control).toEqual(first[1]!.cache_control);
		expect(blocks(long[0]!)[1]!.cache_control).toEqual(mode === "narrow" ? first[1]!.cache_control : undefined);
		expect(sent.map((request) => request.thread?.type)).toEqual(["create", "continue", "continue"]);
		expect(sent[2]!.messages).toHaveLength(1);
		if (mode === "narrow") {
			await send("Continue."); // the retained 25-block turn and its answer straddle the 4k tail boundary
			expect(narrow.inspect(root.id).epoch).toBe(1);
			const reset = sent[3]!;
			expect(reset.thread?.type).toBe("create");
			expect(blocks(reset.messages[0]!)).toEqual(first);
			const after = reset.messages.flatMap(blocks);
			expect(after.some((block) => block.text === agedAnswer)).toBe(false);
			expect(after.filter((block) => block.text?.startsWith("retained block "))).toEqual(recent);
			expect(after.some((block) => block.text === retainedAnswer)).toBe(true);
			expect(after.at(-1)).toEqual({ type: "text", text: "Continue.", cache_control: first[1]!.cache_control });
			expect(after.length - first.length - 1).toBeGreaterThan(20);
		}
	} finally {
		await harness.close(ctx);
		narrow.close();
	}
});

it("preserves earlier TTLs, existing breakpoints, disabled caching and the four-position budget", () => {
	const long = { type: "ephemeral", ttl: "1h" };
	const short = { type: "ephemeral", ttl: "5m" };
	const first = { role: "user", content: [{ type: "text", text: "source" }, { type: "image", source: { data: "fixture" } }] };
	const recent = { role: "user", content: [{ type: "text", text: "latest", cache_control: short }] };
	const tools = [{ name: "read", input_schema: { properties: { cache_control: { type: "string" } } }, cache_control: long }];
	const system = [{ type: "text", text: "stable", cache_control: long }];
	const body = { tools, system, messages: [first, recent] };
	const expected = { ...body, messages: [{ ...first, content: [first.content[0], { ...first.content[1], cache_control: short }] }, recent] };
	const marked = markFirstUserCacheBreakpoint(body);
	expect(marked).toEqual(expected);
	expect(first.content[1]).not.toHaveProperty("cache_control");
	expect(markFirstUserCacheBreakpoint(marked)).toBe(marked);
	const middle = { role: "user", content: [{ type: "text", text: "intermediate", cache_control: long }] };
	const mixed = { messages: [{ role: "user", content: "opening" }, middle, recent] };
	expect(markFirstUserCacheBreakpoint(mixed)).toEqual({ messages: [
		{ role: "user", content: [{ type: "text", text: "opening", cache_control: long }] }, middle, recent,
	] });
	const automaticAndThree = { ...body, cache_control: short };
	const fourExplicit = { ...body, system: [...system, ...system] };
	const noConversationMarker = { ...body, messages: [first, { role: "user", content: "latest" }] };
	const startsWithToolResults = { ...body, messages: [{ role: "user", content: [{ type: "tool_result" }] }, recent] };
	for (const original of [automaticAndThree, fourExplicit, noConversationMarker, startsWithToolResults]) {
		expect(markFirstUserCacheBreakpoint(original)).toBe(original);
	}
});
