import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import { softCeilingSteps } from "../src/engine/index.ts";
import {
  parseTokenInput,
  plainWindowTheme,
  type WindowInspectorData,
  WindowInspectorOverlay,
} from "../src/tui/window-inspector.ts";

function sampleData(overrides: Partial<WindowInspectorData> = {}): WindowInspectorData {
  return {
    enabled: true,
    targetLabel: "antigravity/gemini-4-carbon",
    tokens: 48_000,
    contextWindow: 1_000_000,
    softCeilingTokens: 136_000,
    hardCeilingTokens: 180_000,
    keepRecentTokens: 32_000,
    keepTail: true,
    epoch: 2,
    synthesisMaxTokens: 8192,
    synthesisNote: "idle",
    spillEnabled: true,
    spillRetentionBytes: 64 * 1024 * 1024,
    stagedCount: 1,
    stagedBytes: 8_192,
    checkpoints: true,
    refsTotalCount: 2,
    refsTotalBytes: 36_864,
    ...overrides,
  };
}

const flush = () => new Promise((r) => setTimeout(r, 15));

describe("parseTokenInput", () => {
  it("parses k/m suffixes, plain integers, and off/0 when allowed", () => {
    expect(parseTokenInput("80k")).toBe(80_000);
    expect(parseTokenInput("1.5m")).toBe(1_500_000);
    expect(parseTokenInput("136,000")).toBe(136_000);
    expect(parseTokenInput("off", false)).toBeUndefined();
    expect(parseTokenInput("off", true)).toBe(0);
    expect(parseTokenInput("0", true)).toBe(0);
    expect(parseTokenInput("bogus")).toBeUndefined();
  });
});

describe("WindowInspectorOverlay", () => {
  it("shows recent activity and costs on the activity tab", () => {
    const overlay = new WindowInspectorOverlay({
      data: sampleData({ activity: ["12:34:56  Emergency fallback"], costs: "2 requests · ~$0.12" }),
      initialTab: "activity",
    });
    const history = overlay.render(80).join("\n");
    expect(history).toContain("Emergency fallback");
    expect(history).toContain("$0.12");
  });

  it.each([80, 120])("aligns wrapped activity at %i columns", (width) => {
    const overlay = new WindowInspectorOverlay({
      data: sampleData({ activity: ["12:34:56  Window replaced\nOverlapping 界 " + "word ".repeat(45)] }),
      initialTab: "activity",
    });
    const lines = overlay.render(width);
    for (const line of lines) expect(visibleWidth(line)).toBe(width);
    expect(lines[5].indexOf("Overlapping")).toBe(lines[4].indexOf("Window"));
    expect(lines[6].indexOf("word")).toBe(lines[4].indexOf("Window"));
  });

  it("renders the shared frame with title, badge, two tabs, controls, status, and keys", () => {
    const overlay = new WindowInspectorOverlay({ data: sampleData(), theme: plainWindowTheme });
    const lines = overlay.render(100);
    const out = lines.join("\n");
    expect(lines[0]).toContain("Window Inspector");
    expect(lines[0]).toContain("on · 2 refs");
    expect(lines[1]).toContain("Window");
    expect(lines[1]).toContain("Activity");
    expect(lines[1]).not.toContain("Spilled Refs");
    expect(lines[1]).not.toContain("Synthesis");
    expect(out).toContain("Sliding window");
    expect(out).toContain("Soft cap");
    expect(out).toContain("136k");
    expect(out).toContain("Reasoning notes");
    expect(out).not.toContain("Stage read slices");
    expect(out).toContain("48k / 1M (5%)");
    expect(out).toContain("Ctrl+T on/off");
  });

  it("toggles sliding window with Space and Ctrl+T", async () => {
    const onConfigure = vi.fn(async (patch) => sampleData(patch));
    const overlay = new WindowInspectorOverlay({ data: sampleData(), onConfigure });
    overlay.handleInput(" ");
    await flush();
    expect(onConfigure).toHaveBeenCalledWith({ enabled: false });
    expect(overlay.getData().enabled).toBe(false);

    overlay.handleInput("\x14"); // Ctrl+T
    await flush();
    expect(onConfigure).toHaveBeenLastCalledWith({ enabled: true });
  });

  it("supports inline numeric editing for Soft cap and Tail -> off", async () => {
    const onConfigure = vi.fn(async (patch) => sampleData(patch));
    const overlay = new WindowInspectorOverlay({ data: sampleData(), onConfigure });

    // Move to Soft cap (row 1), press Enter, replace draft with 96k
    overlay.handleInput("\x1b[B"); // Down
    overlay.handleInput("\r"); // Enter -> editing "136k"
    expect(overlay.isEditing()).toBe(true);
    for (let i = 0; i < 4; i++) overlay.handleInput("\x7f"); // Backspace x4
    for (const ch of "96k") overlay.handleInput(ch);
    overlay.handleInput("\r");
    await flush();
    expect(onConfigure).toHaveBeenCalledWith({ softCeilingTokens: 96_000 });

    // Move to Tail (row 2), enter "off"
    overlay.handleInput("\x1b[B");
    overlay.handleInput("\r");
    for (let i = 0; i < 5; i++) overlay.handleInput("\x7f");
    for (const ch of "off") overlay.handleInput(ch);
    overlay.handleInput("\r");
    await flush();
    expect(onConfigure).toHaveBeenLastCalledWith({ keepTail: false });
  });

  it("steps the token overlap and output budget independently, then prepares synthesis", async () => {
    const onConfigure = vi.fn(async (patch) => sampleData(patch));
    const onForceSwap = vi.fn(async () => sampleData({ synthesisNote: "preparing" }));
    const overlay = new WindowInspectorOverlay({ data: sampleData(), onConfigure, onForceSwap });
    expect(overlay.render(100).join("\n")).toContain("32k");
    for (let i = 0; i < 2; i++) overlay.handleInput("\x1b[B"); // row 2 tail
    overlay.handleInput("\x1b[C");
    await flush();
    expect(onConfigure).toHaveBeenCalledWith({ keepRecentTokens: 64_000, keepTail: true });
    overlay.handleInput("\x1b[B"); // row 3 synthesis limit
    overlay.handleInput("\x1b[C");
    await flush();
    expect(onConfigure).toHaveBeenCalledWith({ synthesisMaxTokens: 16_384 });

    for (let i = 0; i < 7; i++) overlay.handleInput("\x1b[B"); // row 10 force swap
    overlay.handleInput("\r");
    await flush();
    expect(onForceSwap).toHaveBeenCalledTimes(1);
    expect(overlay.getData().synthesisNote).toBe("preparing");
  });

  it("steps the soft cap along the window-scaled ladder and handles Kitty CSI-u digits", async () => {
    const onConfigure = vi.fn(async (patch) => sampleData(patch));
    const overlay = new WindowInspectorOverlay({
      data: sampleData({ refsTotalCount: 301, refsTotalBytes: 4_208_396 }),
      theme: plainWindowTheme,
      onConfigure,
    });
    expect(overlay.render(100)[0]).toContain("on · 301 refs (4.0 MiB)");

    const steps = softCeilingSteps(1_000_000);
    const next = steps[steps.findIndex((s) => s > 136_000)]!;
    overlay.handleInput("\x1b[B"); // Soft cap (136k)
    overlay.handleInput("\x1b[C"); // Right -> next window-scaled step
    await flush();
    expect(overlay.getActiveTab()).toBe("window");
    expect(onConfigure).toHaveBeenCalledWith({ softCeilingTokens: next });

    // Typing Kitty CSI-u digit '9', '6', 'k' works when editing Soft cap.
    overlay.handleInput("\r");
    for (let i = 0; i < 4; i++) overlay.handleInput("\x7f");
    overlay.handleInput("\x1b[57u"); // '9'
    overlay.handleInput("\x1b[54u"); // '6'
    overlay.handleInput("\x1b[107u"); // 'k'
    overlay.handleInput("\x1b[13u"); // Enter
    await flush();
    expect(onConfigure).toHaveBeenLastCalledWith({ softCeilingTokens: 96_000 });
  });

  it("switches to Activity tab, refreshes, and closes on Esc", async () => {
    const onRefresh = vi.fn(async () => sampleData({ epoch: 3 }));
    const onClose = vi.fn();
    const overlay = new WindowInspectorOverlay({ data: sampleData(), onRefresh, onClose });

    overlay.handleInput("\t"); // Tab -> Activity
    expect(overlay.getActiveTab()).toBe("activity");

    overlay.handleInput("\x12"); // Ctrl+R
    await flush();
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(overlay.getData().epoch).toBe(3);

    overlay.handleInput("\x1b"); // Esc
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
