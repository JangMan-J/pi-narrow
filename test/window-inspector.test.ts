import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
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
    keepRecentBytes: 131_072,
    keepTail: true,
    epoch: 2,
    synthesisMaxTokens: 8192,
    synthesisNote: "idle",
    spillEnabled: true,
    stageReadSlices: true,
    stagedCount: 1,
    stagedBytes: 8_192,
    refs: [
      {
        ref: "ref:abc12345",
        sha256: "abc12345deadbeef",
        toolName: "read",
        byteLen: 12_288,
        lineCount: 310,
        sourcePath: "src/daemon/runtime.ts",
        createdAtMs: 1_700_000_000_000,
      },
      {
        ref: "ref:def67890",
        sha256: "def67890cafebabe",
        toolName: "bash",
        byteLen: 24_576,
        lineCount: 640,
        label: "npm test",
        createdAtMs: 1_700_000_001_000,
      },
    ],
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
  it("shows recent activity, costs and the full wrapped document, independent of the refs filter", () => {
    const overlay = new WindowInspectorOverlay({
      data: sampleData({ activity: ["12:34:56  Emergency fallback"], costs: "2 requests · ~$0.12",
        document: "Verified startup " + "word ".repeat(240) + "final instruction" }),
      initialTab: "refs",
    });
    overlay.handleInput("x");
    overlay.handleInput("\t");
    expect(overlay.getActiveTab()).toBe("activity");
    const history = overlay.render(80).join("\n");
    expect(history).toContain("Emergency fallback");
    expect(history).toContain("$0.12");
    overlay.handleInput("\t");
    expect(overlay.render(80).join("\n")).toContain("Verified startup");
    for (let i = 0; i < 3; i++) overlay.handleInput("\x1b[6~");
    expect(overlay.render(80).join("\n")).toContain("final instruction");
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

  it("renders the shared frame with title, badge, tabs, controls, status, and keys", () => {
    const overlay = new WindowInspectorOverlay({ data: sampleData(), theme: plainWindowTheme });
    const lines = overlay.render(100);
    const out = lines.join("\n");
    expect(lines[0]).toContain("Window Inspector");
    expect(lines[0]).toContain("on · 2 refs");
    expect(lines[1]).toContain("Window");
    expect(lines[1]).toContain("Spilled Refs");
    expect(out).toContain("Sliding window");
    expect(out).toContain("Soft cap");
    expect(out).toContain("136k");
    expect(out).toContain("48k / 1M (5%) · epoch 2 · idle");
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

    // Move to Tail (row 3), enter "off"
    overlay.handleInput("\x1b[B");
    overlay.handleInput("\x1b[B");
    overlay.handleInput("\r");
    for (let i = 0; i < 4; i++) overlay.handleInput("\x7f");
    for (const ch of "off") overlay.handleInput(ch);
    overlay.handleInput("\r");
    await flush();
    expect(onConfigure).toHaveBeenLastCalledWith({ keepTail: false });
  });

  it("steps the byte overlap and output token budget independently, then prepares synthesis", async () => {
    const onConfigure = vi.fn(async (patch) => sampleData(patch));
    const onForceSwap = vi.fn(async () => sampleData({ synthesisNote: "preparing" }));
    const overlay = new WindowInspectorOverlay({ data: sampleData(), onConfigure, onForceSwap });
    expect(overlay.render(100).join("\n")).toContain("128 KiB");
    for (let i = 0; i < 3; i++) overlay.handleInput("\x1b[B");
    overlay.handleInput("\x1b[C");
    await flush();
    expect(onConfigure).toHaveBeenCalledWith({ keepRecentBytes: 262144, keepTail: true });
    overlay.handleInput("\x1b[B");
    overlay.handleInput("\x1b[C");
    await flush();
    expect(onConfigure).toHaveBeenCalledWith({ synthesisMaxTokens: 16384 });

    for (let i = 0; i < 6; i++) overlay.handleInput("\x1b[B");
    overlay.handleInput("\r");
    await flush();
    expect(onForceSwap).toHaveBeenCalledTimes(1);
    expect(overlay.getData().synthesisNote).toBe("preparing");
  });

  it("handles Kitty CSI-u digits, Left/Right preset stepping, and total refs badge", async () => {
    const onConfigure = vi.fn(async (patch) => sampleData(patch));
    const overlay = new WindowInspectorOverlay({
      data: sampleData({ refsTotalCount: 301, refsTotalBytes: 4_208_396 }),
      theme: plainWindowTheme,
      onConfigure,
    });
    expect(overlay.render(100)[0]).toContain("on · 301 refs (4.0 MiB)");

    // Left/Right on Soft cap steps presets cleanly without switching tabs.
    overlay.handleInput("\x1b[B"); // Soft cap (136k)
    overlay.handleInput("\x1b[C"); // Right -> 160k
    await flush();
    expect(overlay.getActiveTab()).toBe("window");
    expect(onConfigure).toHaveBeenCalledWith({ softCeilingTokens: 160_000 });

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

  it("switches to Spilled Refs tab, fuzzy-filters refs, refreshes, and closes on Esc", async () => {
    const onRefresh = vi.fn(async () => sampleData({ epoch: 3 }));
    const onClose = vi.fn();
    const overlay = new WindowInspectorOverlay({ data: sampleData(), onRefresh, onClose });

    overlay.handleInput("\t"); // Tab -> Spilled Refs
    expect(overlay.getActiveTab()).toBe("refs");
    let out = overlay.render(100).join("\n");
    expect(out).toContain("src/daemon/runtime.ts");
    expect(out).toContain("npm test");

    for (const ch of "runtime") overlay.handleInput(ch);
    out = overlay.render(100).join("\n");
    expect(out).toContain("src/daemon/runtime.ts");
    expect(out).not.toContain("npm test");

    overlay.handleInput("\x12"); // Ctrl+R
    await flush();
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(overlay.getData().epoch).toBe(3);

    overlay.handleInput("\x1b"); // Esc
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
