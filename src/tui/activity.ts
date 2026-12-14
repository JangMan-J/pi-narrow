import type { EntryRenderer, SessionEntry } from "@earendil-works/pi-coding-agent";
import { replaceControlCharacters, Text } from "@earendil-works/pi-tui";
import {
	blockText, type CheckpointData, EMERGENCY_MARKER, formatBytes, formatTokens, isExchangeStart, replayBytes,
	type Swap, type SwapProbe, type SynthesisEvent, type WindowEntry,
} from "../engine/index.ts";

export const ACTIVITY = "pi-narrow.activity";

export type WindowProbe = SwapProbe & { before: number; fallback: boolean };
export type Activity =
	| SynthesisEvent
	| { kind: "inactive"; reason: string }
	| { kind: "compacting"; reason: string }
	| { kind: "adopted"; probe: WindowProbe; bytes: number; exchanges: number; refs: number }
	| { kind: "measured"; probe: WindowProbe & { actual: number } };

export function adoption(swap: Swap, probe: WindowProbe, entries: WindowEntry[]): Activity {
	const refs = new Set<string>();
	const countRefs = (text: string) => {
		for (const match of text.matchAll(/\bref:[a-f0-9]{8,}\b/gi)) refs.add(match[0]);
	};
	countRefs(swap.summary);
	let bytes = 0;
	let exchanges = 0;
	for (const entry of entries.slice(swap.cut)) {
		if (isExchangeStart(entry)) exchanges++;
		for (const message of entry.messages) {
			bytes += replayBytes(message);
			countRefs(blockText(message.content));
		}
	}
	return { kind: "adopted", probe, bytes, exchanges, refs: refs.size };
}

export function savings(before: number, after: number) {
	const percent = Math.round(100 * (before - after) / before);
	return percent < 0 ? `${-percent}% larger` : `${percent}% reclaimed`;
}

function describe(event: Activity): { title: string; detail?: string; warning?: boolean } {
	switch (event.kind) {
		case "started":
			return {
				title: "Background synthesis started",
				detail: `${event.target} · ${formatTokens(event.tokens)} input · ${formatTokens(event.budget)} output budget`,
			};
		case "ready": {
			const percent = event.input ? Number((100 * event.cached / event.input).toFixed(1)) + "%" : "unknown";
			return {
				title: `Synthesis ready in ${(event.duration / 1000).toFixed(1)}s · awaiting boundary`,
				detail: `${event.output.toLocaleString("en-US")} output · ${percent} cached (${formatTokens(event.cached)}/${formatTokens(event.input)} input)`,
			};
		}
		case "failed":
		case "discarded":
			return { title: `Synthesis ${event.kind} — ${event.reason}`, warning: true };
		case "held":
			return { title: `Window unchanged — ${event.reason}`, warning: true };
		case "inactive":
			return { title: `Inactive — ${event.reason}`, warning: true };
		case "compacting":
			return { title: event.reason, warning: true };
		case "adopted": {
			const { before, estimated, fallback, epoch } = event.probe;
			const action = fallback ? "Emergency fallback — hard ceiling reached" : "Window replaced";
			return {
				title: `${action} · epoch ${epoch}`,
				warning: fallback,
				detail: `${formatTokens(before)} → ~${formatTokens(estimated)} · projected ${savings(before, estimated)}\n` +
					`${formatBytes(event.bytes)} retained · ${event.exchanges} exchange${event.exchanges === 1 ? "" : "s"} · ${event.refs} spill ref${event.refs === 1 ? "" : "s"}`,
			};
		}
		case "measured": {
			const { epoch, before, actual, estimated } = event.probe;
			return {
				title: `Measured epoch ${epoch} · ${formatTokens(before)} → ${formatTokens(actual)} · ${savings(before, actual)}`,
				detail: `Predicted ${formatTokens(estimated)} · ${savings(before, estimated)}`,
			};
		}
	}
}

// Documents and errors can contain arbitrary terminal control sequences.
function plain(text: string): string {
	return text.split("\n").map(replaceControlCharacters).join("\n");
}

export const renderActivity: EntryRenderer<Activity> = ({ data }, _, theme) => {
	if (!data) return;
	const { title, detail, warning } = describe(data);
	const head = theme.fg(warning ? "warning" : "accent", `${warning ? "⚠" : "◆"} Narrow · ${plain(title)}`);
	const body = detail ? theme.fg("muted", "\n  " + plain(detail).replaceAll("\n", "\n  ")) : "";
	return new Text(head + body, 0, 0);
};

export const renderCheckpoint: EntryRenderer<CheckpointData> = ({ data }, _, theme) => {
	if (!data?.summary) return;
	const head = theme.fg("dim", "◇ Reasoning");
	const body = theme.fg("muted", "  " + plain(data.summary).replaceAll("\n", "\n  "));
	return new Text(`${head}\n${body}`, 0, 0);
};

export function activityOf(entry: SessionEntry) {
	return entry.type === "custom" && entry.customType === ACTIVITY ? entry.data as Activity | undefined : undefined;
}

export function readActivity(branch: SessionEntry[]) {
	const activity: string[] = [];
	let document: string | undefined;
	let legacyHandoff: string | undefined;
	let requests = 0, input = 0, output = 0, cost = 0, priced = 0;
	for (const entry of branch) {
		// Before activity records, only adopted handoffs survived. A fallback may include an older one.
		if (entry.type === "compaction" && (entry.details as { narrow?: boolean })?.narrow &&
			!entry.summary.includes(EMERGENCY_MARKER)) legacyHandoff = entry.summary;
		if (entry.type === "usage" && entry.kind === "baton" && entry.note?.startsWith("synthesis ")) {
			const usage = entry.usage;
			requests++;
			input += usage.input + usage.cacheRead + usage.cacheWrite;
			output += usage.output;
			if (Number.isFinite(usage.cost?.total)) {
				priced++;
				cost += usage.cost.total;
			}
		}
		const event = activityOf(entry);
		if (!event) continue;
		if (event.kind === "ready") document = event.document;
		const { title, detail } = describe(event);
		const time = entry.timestamp.slice(11, 19);
		activity.push(plain(`${time}  ${title}${detail ? "\n" + detail : ""}`));
	}
	const price = priced ? `~$${cost.toFixed(2)}${priced < requests ? " + ?" : ""}` : "cost unavailable";
	const costs = requests ? `${requests} request${requests === 1 ? "" : "s"} · ${formatTokens(input)} in · ${formatTokens(output)} out · ${price}` : "No synthesis usage recorded";
	document ??= legacyHandoff;
	return { activity: activity.reverse(), document: document && plain(document), costs };
}
