import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  decodeKittyPrintable,
  type Focusable,
  fuzzyFilter,
  Input,
  isKeyRelease,
  Key,
  matchesKey,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import {
  BATON_THINKING_STEPS,
  type BatonThinkingLevel,
  formatBytes,
  formatTokens,
  HARD_CEILING_STEPS,
  type NarrowConfig,
  SOFT_CEILING_STEPS,
  SPILL_BYTES_STEPS,
  type SwapProbe,
  swapErrorPct,
  TAIL_TOKENS_STEPS,
  type ArtifactMeta,
} from "../engine/index.ts";
import {
  contentWidth,
  FRAME_ROWS,
  frameLines,
  type FrameStyle,
  KEYS,
  type Measure,
  renderTabBar,
  spread,
  windowStart,
} from "./frame.ts";

export type WindowTab = "window" | "refs";
export type WindowControlId =
  | "enabled"
  | "softCeilingTokens"
  | "hardCeilingTokens"
  | "keepRecentTokens"
  | "batonModel"
  | "batonThinkingLevel"
  | "spillEnabled"
  | "spillThresholdBytes"
  | "readSpillThresholdBytes"
  | "searchSpillThresholdBytes"
  | "stageReadSlices"
  | "forceSwap";

export const WINDOW_TABS: readonly { id: WindowTab; label: string }[] = [
  { id: "window", label: "Window" },
  { id: "refs", label: "Spilled Refs" },
];

export interface WindowTheme {
  fg(color: "accent" | "border" | "dim" | "muted" | "text" | "error", text: string): string;
  bold(text: string): string;
  inverse(text: string): string;
}

export const plainWindowTheme: WindowTheme = {
  fg: (_c, text) => text,
  bold: (text) => text,
  inverse: (text) => text,
};

export interface WindowInspectorData {
  readonly enabled: boolean;
  readonly targetLabel: string;
  readonly tokens: number | undefined;
  readonly contextWindow: number;
  readonly softCeilingTokens: number;
  readonly hardCeilingTokens: number;
  readonly keepRecentTokens: number;
  readonly keepTail: boolean;
  readonly epoch: number;
  readonly batonModel: string;
  readonly batonThinkingLevel: BatonThinkingLevel;
  readonly batonNote: string;
  readonly spillEnabled: boolean;
  readonly spillThresholdBytes?: number;
  readonly readSpillThresholdBytes?: number;
  readonly searchSpillThresholdBytes?: number;
  readonly stageReadSlices: boolean;
  readonly stagedCount: number;
  readonly stagedBytes: number;
  readonly swapProbe?: SwapProbe;
  readonly refs: readonly ArtifactMeta[];
  readonly refsTotalCount?: number;
  readonly refsTotalBytes?: number;
}

export type WindowConfigPatch = Partial<
  Pick<
    NarrowConfig,
    | "enabled"
    | "softCeilingTokens"
    | "hardCeilingTokens"
    | "keepRecentTokens"
    | "keepTail"
    | "batonModel"
    | "batonThinkingLevel"
    | "spillEnabled"
    | "spillThresholdBytes"
    | "readSpillThresholdBytes"
    | "searchSpillThresholdBytes"
    | "stageReadSlices"
  >
>;

export interface WindowInspectorOverlayOptions {
  data: WindowInspectorData;
  theme?: WindowTheme;
  initialTab?: WindowTab;
  onRefresh?: () => Promise<WindowInspectorData> | WindowInspectorData;
  onConfigure?: (patch: WindowConfigPatch) => Promise<WindowInspectorData> | WindowInspectorData;
  onForceSwap?: () => Promise<WindowInspectorData> | WindowInspectorData;
  onClose?: () => void;
  onRender?: () => void;
}

type RowKind = "toggle" | "number" | "bytes" | "text" | "cycle" | "action";

interface InspectorRow {
  id?: WindowControlId;
  kind?: RowKind;
  label?: string;
  value?: string;
  rawTokens?: number;
  rawBytes?: number;
  rawText?: string;
  text: string;
  detail: string;
  search: string;
}

const measure: Measure = {
  width: visibleWidth,
  truncate: (text, width) => (width <= 0 ? "" : truncateToWidth(text, width, width > 1 ? "…" : "")),
};

function printableFromInput(data: string): string | undefined {
  if (!data) return undefined;
  if (data.startsWith("\x1b[") && data.endsWith("u")) {
    return decodeKittyPrintable(data);
  }
  if (/^[\x20-\x7e]+$/.test(data)) return data;
  return undefined;
}

export function parseTokenInput(raw: string, allowZero = false): number | undefined {
  const s = raw.trim().replace(/[,\s_]+/g, "").toLowerCase();
  if (!s) return undefined;
  if (allowZero && (s === "0" || s === "off" || s === "none")) return 0;
  const m = /^(\d+(?:\.\d+)?)(k|m)?$/.exec(s);
  if (!m) return undefined;
  const num = Number.parseFloat(m[1]!);
  if (!Number.isFinite(num)) return undefined;
  const mult = m[2] === "m" ? 1_000_000 : m[2] === "k" ? 1_000 : 1;
  const tokens = Math.round(num * mult);
  if (tokens > 2_000_000) return undefined;
  if (!allowZero && tokens <= 0) return undefined;
  return tokens;
}

export function parseByteInput(raw: string): number | undefined {
  const s = raw.trim().replace(/[,\s_]+/g, "").toLowerCase();
  if (!s) return undefined;
  const m = /^(\d+(?:\.\d+)?)(k|kib|kb|b)?$/.exec(s);
  if (!m) return undefined;
  const num = Number.parseFloat(m[1]!);
  if (!Number.isFinite(num) || num <= 0) return undefined;
  const unit = m[2];
  const mult = unit === "k" || unit === "kib" ? 1_024 : unit === "kb" ? 1_000 : 1;
  const bytes = Math.round(num * mult);
  if (bytes < 1_024 || bytes > 524_288) return undefined;
  return bytes;
}

function compactDraftForTokens(tokens: number): string {
  if (tokens <= 0) return "0";
  if (tokens % 1_000_000 === 0) return `${tokens / 1_000_000}M`;
  if (tokens % 1_000 === 0) return `${tokens / 1_000}k`;
  return String(tokens);
}

function compactDraftForBytes(bytes: number): string {
  if (bytes % 1_024 === 0) return `${bytes / 1_024}k`;
  return String(bytes);
}

function stepInList(steps: readonly number[], current: number, delta: 1 | -1): number {
  const exact = steps.indexOf(current);
  if (exact >= 0) {
    return steps[(exact + delta + steps.length) % steps.length]!;
  }
  if (delta > 0) {
    return steps.find((v) => v > current) ?? steps[0]!;
  }
  for (let i = steps.length - 1; i >= 0; i--) {
    if (steps[i]! < current) return steps[i]!;
  }
  return steps[steps.length - 1]!;
}

const LABEL_COL_W = 20;

export function formatWindowRows(d: WindowInspectorData): InspectorRow[] {
  const row = (
    id: WindowControlId,
    kind: RowKind,
    label: string,
    value: string,
    extra: { rawTokens?: number; rawBytes?: number; rawText?: string } = {},
  ): InspectorRow => ({
    id,
    kind,
    label,
    value,
    ...extra,
    text: `${label.padEnd(LABEL_COL_W)}${value}`,
    detail: `${label}: ${value}`,
    search: `${label} ${value}`,
  });

  const tailValue = d.keepTail ? formatTokens(d.keepRecentTokens) : "off (clean baton)";
  const spillDefault = d.spillThresholdBytes ?? 6_144;
  const spillRead = d.readSpillThresholdBytes ?? 8_192;
  const spillSearch = d.searchSpillThresholdBytes ?? 4_096;
  return [
    row("enabled", "toggle", "Sliding window", d.enabled ? `on (${d.targetLabel})` : `off (${d.targetLabel})`),
    row("softCeilingTokens", "number", "Soft cap", formatTokens(d.softCeilingTokens), { rawTokens: d.softCeilingTokens }),
    row("hardCeilingTokens", "number", "Hard cap", formatTokens(d.hardCeilingTokens), { rawTokens: d.hardCeilingTokens }),
    row("keepRecentTokens", "number", "Tail", tailValue, { rawTokens: d.keepTail ? d.keepRecentTokens : 0 }),
    row("batonModel", "text", "Baton model", d.batonModel, { rawText: d.batonModel }),
    row("batonThinkingLevel", "cycle", "Baton thinking", d.batonThinkingLevel),
    row("spillEnabled", "toggle", "Spill outputs", d.spillEnabled ? "on" : "off"),
    row("spillThresholdBytes", "bytes", "Spill default", formatBytes(spillDefault), { rawBytes: spillDefault }),
    row("readSpillThresholdBytes", "bytes", "Spill read", formatBytes(spillRead), { rawBytes: spillRead }),
    row("searchSpillThresholdBytes", "bytes", "Spill search", formatBytes(spillSearch), { rawBytes: spillSearch }),
    row("stageReadSlices", "toggle", "Stage read slices", `${d.stageReadSlices ? "on" : "off"} (${d.stagedCount} · ${formatBytes(d.stagedBytes)})`),
    row("forceSwap", "action", "Force baton swap", d.batonNote),
  ];
}

export function formatWindowHint(d: WindowInspectorData): string {
  const capStr = d.contextWindow > 0 ? formatTokens(d.contextWindow) : "—";
  const nowTokens = d.tokens ?? (d.swapProbe && d.swapProbe.actual === undefined ? d.swapProbe.estimated : undefined);
  const nowStr =
    d.tokens !== undefined
      ? formatTokens(d.tokens)
      : nowTokens !== undefined
        ? `~${formatTokens(nowTokens)}`
        : "?";
  const pctStr =
    nowTokens !== undefined && d.contextWindow > 0 ? ` (${Math.round((nowTokens / d.contextWindow) * 100)}%)` : "";
  const errPct = d.swapProbe ? swapErrorPct(d.swapProbe) : undefined;
  const probeStr =
    d.swapProbe && errPct !== undefined ? ` · swap ${errPct >= 0 ? "+" : ""}${errPct}%` : "";
  return `${nowStr} / ${capStr}${pctStr} · epoch ${d.epoch} · ${d.batonNote}${probeStr}`;
}

export function formatRefRows(refs: readonly ArtifactMeta[]): InspectorRow[] {
  return refs.map((item) => {
    const ref = item.ref.startsWith("ref:") ? item.ref : `ref:${item.ref}`;
    const path = item.sourcePath ?? item.label ?? "-";
    const text = `${ref} · ${item.toolName} · ${path} · ${item.lineCount}L · ${formatBytes(item.byteLen)}`;
    const detail = `${ref} tool=${item.toolName} path=${path} lines=${item.lineCount} bytes=${item.byteLen}`;
    return { text, detail, search: `${text} ${detail}` };
  });
}

function tabHeader(tab: WindowTab): { header: string; emptyMessage: string } {
  switch (tab) {
    case "window":
      return { header: "  Setting             Value", emptyMessage: "No window settings." };
    case "refs":
      return { header: "  Ref · Tool · Path · Lines · Bytes", emptyMessage: "No spilled refs." };
  }
}

export class WindowInspectorOverlay implements Component, Focusable {
  private readonly input: Input;
  private readonly theme: WindowTheme;
  private data: WindowInspectorData;
  private activeTab: WindowTab;
  private selected = 0;
  private isFocused = false;
  private refreshing = false;
  private refreshSeq = 0;
  private refreshError: string | undefined;
  private editing: { id: WindowControlId; mode: "number" | "bytes" | "text"; draft: string; cursor: number } | undefined;
  private disposed = false;
  private readonly onRefresh?: () => Promise<WindowInspectorData> | WindowInspectorData;
  private readonly onConfigure?: (patch: WindowConfigPatch) => Promise<WindowInspectorData> | WindowInspectorData;
  private readonly onForceSwap?: () => Promise<WindowInspectorData> | WindowInspectorData;
  private readonly onClose?: () => void;
  private readonly onRender?: () => void;

  constructor(options: WindowInspectorOverlayOptions) {
    this.data = options.data;
    this.theme = options.theme ?? plainWindowTheme;
    this.activeTab = options.initialTab ?? "window";
    this.onRefresh = options.onRefresh;
    this.onConfigure = options.onConfigure;
    this.onForceSwap = options.onForceSwap;
    this.onClose = options.onClose;
    this.onRender = options.onRender;
    this.input = new Input();
    this.input.focused = this.activeTab === "refs";
  }

  get focused(): boolean {
    return this.isFocused;
  }

  set focused(value: boolean) {
    this.isFocused = value;
    this.input.focused = value && this.activeTab === "refs";
  }

  getActiveTab(): WindowTab {
    return this.activeTab;
  }

  getSelectedIndex(): number {
    return this.selected;
  }

  getData(): Readonly<WindowInspectorData> {
    return this.data;
  }

  isEditing(): boolean {
    return this.editing !== undefined;
  }

  setTab(tab: WindowTab): void {
    this.editing = undefined;
    this.refreshError = undefined;
    this.activeTab = tab;
    this.selected = 0;
    this.input.focused = this.isFocused && tab === "refs";
    this.onRender?.();
  }

  async refresh(): Promise<void> {
    if (!this.onRefresh || this.disposed) return;
    await this.runAsyncUpdate(() => this.onRefresh!());
  }

  private async applyConfigure(patch: WindowConfigPatch): Promise<void> {
    if (this.disposed || !this.onConfigure) return;
    await this.runAsyncUpdate(() => this.onConfigure!(patch));
  }

  private async runAsyncUpdate(fn: () => Promise<WindowInspectorData> | WindowInspectorData): Promise<void> {
    const seq = ++this.refreshSeq;
    this.refreshing = true;
    this.refreshError = undefined;
    this.onRender?.();
    try {
      const next = await fn();
      if (this.disposed || seq !== this.refreshSeq) return;
      this.data = next;
      const total = this.filteredRows().length;
      this.selected = total > 0 ? Math.min(this.selected, total - 1) : 0;
    } catch (error) {
      if (this.disposed || seq !== this.refreshSeq) return;
      this.refreshError = error instanceof Error ? error.message : String(error);
    } finally {
      if (!this.disposed && seq === this.refreshSeq) {
        this.refreshing = false;
        this.onRender?.();
      }
    }
  }

  private beginInlineEdit(row: InspectorRow, initialDraft?: string): void {
    if (!row.id || !this.onConfigure) return;
    if (row.kind !== "number" && row.kind !== "bytes" && row.kind !== "text") return;
    const draft =
      initialDraft ??
      (row.kind === "number"
        ? compactDraftForTokens(row.rawTokens ?? 0)
        : row.kind === "bytes"
          ? compactDraftForBytes(row.rawBytes ?? 4_096)
          : (row.rawText ?? ""));
    this.editing = { id: row.id, mode: row.kind, draft, cursor: draft.length };
    this.refreshError = undefined;
    this.onRender?.();
  }

  private commitInlineEdit(ed: NonNullable<WindowInspectorOverlay["editing"]>): boolean {
    if (ed.mode === "number") {
      const allowZero = ed.id === "keepRecentTokens";
      const tokens = parseTokenInput(ed.draft, allowZero);
      if (tokens === undefined) {
        this.refreshError = `Enter a token count like 80k or 80000${allowZero ? " (or off)" : ""}`;
        this.onRender?.();
        return false;
      }
      this.editing = undefined;
      this.refreshError = undefined;
      if (ed.id === "keepRecentTokens") {
        if (tokens === 0) void this.applyConfigure({ keepTail: false });
        else void this.applyConfigure({ keepRecentTokens: tokens, keepTail: true });
      } else if (ed.id === "softCeilingTokens") {
        void this.applyConfigure({ softCeilingTokens: tokens });
      } else if (ed.id === "hardCeilingTokens") {
        void this.applyConfigure({ hardCeilingTokens: tokens });
      }
      return true;
    }

    if (ed.mode === "bytes") {
      const bytes = parseByteInput(ed.draft);
      if (bytes === undefined) {
        this.refreshError = "Enter a byte threshold like 6k, 8192, or 16k (1k–512k)";
        this.onRender?.();
        return false;
      }
      this.editing = undefined;
      this.refreshError = undefined;
      if (ed.id === "spillThresholdBytes") void this.applyConfigure({ spillThresholdBytes: bytes });
      else if (ed.id === "readSpillThresholdBytes") void this.applyConfigure({ readSpillThresholdBytes: bytes });
      else if (ed.id === "searchSpillThresholdBytes") void this.applyConfigure({ searchSpillThresholdBytes: bytes });
      return true;
    }

    const val = ed.draft.trim();
    if (!val) {
      this.refreshError = "Enter <provider/id>, same, or auto";
      this.onRender?.();
      return false;
    }
    this.editing = undefined;
    this.refreshError = undefined;
    void this.applyConfigure({ batonModel: val });
    return true;
  }

  private handleEditingInput(data: string): void {
    const ed = this.editing;
    if (!ed) return;
    if (matchesKey(data, Key.escape)) {
      this.editing = undefined;
      this.refreshError = undefined;
      this.onRender?.();
      return;
    }
    if (matchesKey(data, Key.enter)) {
      this.commitInlineEdit(ed);
      return;
    }
    if (matchesKey(data, Key.up)) {
      this.editing = undefined;
      this.refreshError = undefined;
      this.moveSelection(-1, true);
      return;
    }
    if (matchesKey(data, Key.down)) {
      this.editing = undefined;
      this.refreshError = undefined;
      this.moveSelection(1, true);
      return;
    }
    if (matchesKey(data, Key.left)) {
      ed.cursor = Math.max(0, ed.cursor - 1);
      this.onRender?.();
      return;
    }
    if (matchesKey(data, Key.right)) {
      ed.cursor = Math.min(ed.draft.length, ed.cursor + 1);
      this.onRender?.();
      return;
    }
    if (matchesKey(data, Key.home)) {
      ed.cursor = 0;
      this.onRender?.();
      return;
    }
    if (matchesKey(data, Key.end)) {
      ed.cursor = ed.draft.length;
      this.onRender?.();
      return;
    }
    if (matchesKey(data, Key.backspace) || data === "\x7f" || data === "\b") {
      if (ed.cursor > 0) {
        ed.draft = ed.draft.slice(0, ed.cursor - 1) + ed.draft.slice(ed.cursor);
        ed.cursor -= 1;
        this.refreshError = undefined;
        this.onRender?.();
      }
      return;
    }
    if (matchesKey(data, Key.delete)) {
      if (ed.cursor < ed.draft.length) {
        ed.draft = ed.draft.slice(0, ed.cursor) + ed.draft.slice(ed.cursor + 1);
        this.refreshError = undefined;
        this.onRender?.();
      }
      return;
    }
    const ch = printableFromInput(data);
    const valid =
      ed.mode === "number" || ed.mode === "bytes"
        ? /^[0-9a-zA-Z._]+$/
        : /^[\x20-\x7e]+$/;
    if (ch && valid.test(ch)) {
      ed.draft = ed.draft.slice(0, ed.cursor) + ch + ed.draft.slice(ed.cursor);
      ed.cursor += ch.length;
      this.refreshError = undefined;
      this.onRender?.();
    }
  }

  private stepRow(current: InspectorRow, delta: 1 | -1): void {
    if (!current.id || !this.onConfigure) return;
    if (current.kind === "toggle") {
      if (current.id === "enabled") void this.applyConfigure({ enabled: !this.data.enabled });
      else if (current.id === "spillEnabled") void this.applyConfigure({ spillEnabled: !this.data.spillEnabled });
      else if (current.id === "stageReadSlices") void this.applyConfigure({ stageReadSlices: !this.data.stageReadSlices });
      return;
    }
    if (current.kind === "cycle" && current.id === "batonThinkingLevel") {
      const idx = BATON_THINKING_STEPS.indexOf(this.data.batonThinkingLevel);
      const next = BATON_THINKING_STEPS[(idx + delta + BATON_THINKING_STEPS.length) % BATON_THINKING_STEPS.length]!;
      void this.applyConfigure({ batonThinkingLevel: next });
      return;
    }
    if (current.id === "softCeilingTokens") {
      void this.applyConfigure({
        softCeilingTokens: stepInList(SOFT_CEILING_STEPS, this.data.softCeilingTokens, delta),
      });
    } else if (current.id === "hardCeilingTokens") {
      void this.applyConfigure({
        hardCeilingTokens: stepInList(HARD_CEILING_STEPS, this.data.hardCeilingTokens, delta),
      });
    } else if (current.id === "keepRecentTokens") {
      const next = stepInList(TAIL_TOKENS_STEPS, this.data.keepRecentTokens, delta);
      void this.applyConfigure({ keepRecentTokens: next, keepTail: true });
    } else if (current.id === "spillThresholdBytes") {
      void this.applyConfigure({
        spillThresholdBytes: stepInList(SPILL_BYTES_STEPS, this.data.spillThresholdBytes ?? 6_144, delta),
      });
    } else if (current.id === "readSpillThresholdBytes") {
      void this.applyConfigure({
        readSpillThresholdBytes: stepInList(SPILL_BYTES_STEPS, this.data.readSpillThresholdBytes ?? 8_192, delta),
      });
    } else if (current.id === "searchSpillThresholdBytes") {
      void this.applyConfigure({
        searchSpillThresholdBytes: stepInList(SPILL_BYTES_STEPS, this.data.searchSpillThresholdBytes ?? 4_096, delta),
      });
    } else if (current.id === "batonModel") {
      this.beginInlineEdit(current);
    }
  }

  private activateRow(current: InspectorRow): void {
    if (!current.id) return;
    if (current.kind === "toggle") {
      if (current.id === "enabled") void this.applyConfigure({ enabled: !this.data.enabled });
      else if (current.id === "spillEnabled") void this.applyConfigure({ spillEnabled: !this.data.spillEnabled });
      else if (current.id === "stageReadSlices") void this.applyConfigure({ stageReadSlices: !this.data.stageReadSlices });
      return;
    }
    if (current.kind === "cycle" && current.id === "batonThinkingLevel") {
      const idx = BATON_THINKING_STEPS.indexOf(this.data.batonThinkingLevel);
      const next = BATON_THINKING_STEPS[(idx + 1) % BATON_THINKING_STEPS.length]!;
      void this.applyConfigure({ batonThinkingLevel: next });
      return;
    }
    if (current.kind === "action" && current.id === "forceSwap" && this.onForceSwap) {
      void this.runAsyncUpdate(() => this.onForceSwap!());
      return;
    }
    if ((current.kind === "number" || current.kind === "bytes" || current.kind === "text") && this.onConfigure) {
      this.beginInlineEdit(current);
    }
  }

  handleInput(data: string): void {
    if (isKeyRelease(data)) return;
    if (this.editing) {
      this.handleEditingInput(data);
      return;
    }
    if (matchesKey(data, Key.escape) || matchesKey(data, "ctrl+c")) {
      this.onClose?.();
      return;
    }
    if (this.onConfigure && matchesKey(data, "ctrl+t")) {
      void this.applyConfigure({ enabled: !this.data.enabled });
      return;
    }
    if (KEYS.reset.some((k) => matchesKey(data, k))) {
      void this.refresh();
      return;
    }
    if (KEYS.nextTab.some((k) => matchesKey(data, k))) {
      this.stepTab(1);
      return;
    }
    if (KEYS.prevTab.some((k) => matchesKey(data, k))) {
      this.stepTab(-1);
      return;
    }

    if (this.activeTab === "window") {
      if (matchesKey(data, Key.up)) {
        this.moveSelection(-1, true);
        return;
      }
      if (matchesKey(data, Key.down)) {
        this.moveSelection(1, true);
        return;
      }
      if (KEYS.pageUp.some((k) => matchesKey(data, k))) {
        this.moveSelection(-FRAME_ROWS, false);
        return;
      }
      if (KEYS.pageDown.some((k) => matchesKey(data, k))) {
        this.moveSelection(FRAME_ROWS, false);
        return;
      }
      const rows = this.filteredRows();
      const idx = rows.length > 0 ? Math.max(0, Math.min(this.selected, rows.length - 1)) : 0;
      const current = rows[idx];
      if (!current) return;
      if (matchesKey(data, Key.left)) {
        this.stepRow(current, -1);
        return;
      }
      if (matchesKey(data, Key.right)) {
        this.stepRow(current, 1);
        return;
      }
      const isSpace = matchesKey(data, Key.space) || data === " ";
      const isEnter = matchesKey(data, Key.enter);
      if (isEnter || (isSpace && (current.kind === "toggle" || current.kind === "cycle" || current.kind === "action"))) {
        this.activateRow(current);
        return;
      }
      const ch = printableFromInput(data);
      if ((current.kind === "number" || current.kind === "bytes") && ch && /^[0-9]$/.test(ch) && this.onConfigure) {
        this.beginInlineEdit(current, ch);
        return;
      }
      return;
    }

    if (this.input.getValue() === "" && matchesKey(data, Key.left)) {
      this.stepTab(-1);
      return;
    }
    if (this.input.getValue() === "" && matchesKey(data, Key.right)) {
      this.stepTab(1);
      return;
    }
    if (KEYS.pageUp.some((k) => matchesKey(data, k))) {
      this.moveSelection(-FRAME_ROWS, false);
      return;
    }
    if (KEYS.pageDown.some((k) => matchesKey(data, k))) {
      this.moveSelection(FRAME_ROWS, false);
      return;
    }
    if (matchesKey(data, Key.up)) {
      this.moveSelection(-1, true);
      return;
    }
    if (matchesKey(data, Key.down)) {
      this.moveSelection(1, true);
      return;
    }
    const before = this.input.getValue();
    this.input.handleInput(data);
    if (this.input.getValue() !== before) this.selected = 0;
    this.onRender?.();
  }

  private renderInlineDraft(draft: string, cursor: number): string {
    const pos = Math.max(0, Math.min(cursor, draft.length));
    const before = draft.slice(0, pos);
    const at = draft[pos];
    const after = at !== undefined ? draft.slice(pos + 1) : "";
    const cursorGlyph = at !== undefined ? this.theme.inverse(at) : this.theme.fg("accent", "▏");
    return `${this.theme.fg("text", before)}${cursorGlyph}${this.theme.fg("text", after)}`;
  }

  render(termWidth: number): string[] {
    const innerBound = Math.max(1, termWidth - 4);
    const width = Math.min(contentWidth(termWidth, 30), innerBound);
    const style: FrameStyle = {
      accent: (t) => this.theme.fg("accent", t),
      bold: (t) => this.theme.bold(t),
      border: (t) => this.theme.fg("border", t),
    };

    const activeIdx = Math.max(0, WINDOW_TABS.findIndex((t) => t.id === this.activeTab));
    const tabs = renderTabBar(
      WINDOW_TABS.map((t) => ` ${t.label} `),
      activeIdx,
      width,
      {
        active: (t) => this.theme.bold(this.theme.fg("accent", t)),
        inactive: (t) => this.theme.fg("dim", t),
        sep: (t) => this.theme.fg("border", t),
        overflow: (t) => this.theme.fg("dim", t),
      },
      measure,
    );

    const inputWidth = Math.max(10, width - 2);
    const inputLine =
      this.activeTab === "refs"
        ? `  ${this.input.render(inputWidth - 2)[0] ?? ""}`
        : undefined;

    const { header, emptyMessage } = tabHeader(this.activeTab);
    const filtered = this.filteredRows();
    const total = filtered.length;
    const selected = total > 0 ? Math.max(0, Math.min(this.selected, total - 1)) : 0;
    const rowsCount = this.activeTab === "window" ? Math.min(FRAME_ROWS, Math.max(4, total)) : FRAME_ROWS;
    const totalRefs = this.data.refsTotalCount ?? this.data.refs.length;
    const totalBytes = this.data.refsTotalBytes;

    let rows: string[];
    let status: string;
    if (total === 0) {
      const tabLabel = WINDOW_TABS.find((t) => t.id === this.activeTab)?.label.toLowerCase() ?? "items";
      const empty = this.input.getValue().trim() ? `No matching ${tabLabel}.` : emptyMessage;
      rows = [`  ${this.theme.fg("dim", empty)}`];
      status = this.refreshError
        ? this.theme.fg("error", `(0/0) Refresh failed: ${this.refreshError}`)
        : this.theme.fg("muted", `(0/0) ${empty}`);
    } else if (this.activeTab === "window") {
      const start = windowStart(selected, total, rowsCount);
      rows = filtered.slice(start, start + rowsCount).map((row, offset) => {
        const index = start + offset;
        if (this.editing && row.id === this.editing.id) {
          const label = (row.label ?? "").padEnd(LABEL_COL_W);
          return `${this.theme.bold(this.theme.fg("accent", `▸ ${label}`))}${this.renderInlineDraft(this.editing.draft, this.editing.cursor)}`;
        }
        if (index === selected) {
          return this.theme.bold(this.theme.fg("accent", `▸ ${row.text}`));
        }
        return `  ${row.text}`;
      });
      if (this.refreshError) {
        status = this.theme.fg("error", this.refreshError);
      } else if (this.editing) {
        const allowZero = this.editing.id === "keepRecentTokens";
        status =
          this.editing.mode === "number"
            ? this.theme.fg("muted", `Type token count (e.g. 80k, 112000${allowZero ? ", or off" : ""}) · Enter save · Esc cancel`)
            : this.editing.mode === "bytes"
              ? this.theme.fg("muted", "Type byte size (e.g. 4k, 8k, 16384) · Enter save · Esc cancel")
              : this.theme.fg("muted", "Type <provider/id>, same, or auto · Enter save · Esc cancel");
      } else {
        status = this.theme.fg("dim", `(${selected + 1}/${total}) ${formatWindowHint(this.data)}`);
      }
    } else {
      const start = windowStart(selected, total, rowsCount);
      rows = filtered.slice(start, start + rowsCount).map((row, offset) => {
        const index = start + offset;
        if (index === selected) {
          return this.theme.bold(this.theme.fg("accent", `▸ ${row.text}`));
        }
        return `  ${row.text}`;
      });
      const current = filtered[selected]!;
      const savedNote = totalRefs > this.data.refs.length ? ` of ${totalRefs} saved` : "";
      const pos = `(${selected + 1}/${total}${savedNote})`;
      status = this.refreshError
        ? this.theme.fg("error", `${pos} Refresh failed: ${this.refreshError}`)
        : `${this.theme.fg("accent", pos)} ${this.theme.fg("muted", current.detail)}`;
    }

    const swBadge = this.data.enabled ? "on" : "off";
    const sizeNote = totalBytes !== undefined ? ` (${formatBytes(totalBytes)})` : "";
    const badge = this.refreshing ? "refreshing…" : `${swBadge} · ${totalRefs} refs${sizeNote}`;
    const leftKeys = this.editing
      ? "Enter save · Esc cancel"
      : this.activeTab === "window"
        ? "↑↓ select · ←→ step · Space/Enter toggle or edit · Tab tab · Ctrl+T on/off · Ctrl+R refresh · Esc close"
        : "Tab/←→ tab · ↑↓ row · PgUp/Dn page · Ctrl+R refresh · Esc close";
    const rightKeys = this.refreshing ? "refreshing…" : "";
    const keys = rightKeys ? (spread(leftKeys, rightKeys, width, measure) ?? leftKeys) : leftKeys;

    return frameLines(
      {
        title: "Window Inspector",
        badge,
        tabs,
        ...(inputLine !== undefined ? { input: inputLine } : {}),
        header: this.theme.fg("muted", header),
        rows,
        rowsCount,
        status,
        keys: this.theme.fg("dim", keys),
      },
      width,
      termWidth,
      style,
      measure,
    );
  }

  invalidate(): void {
    this.input.invalidate();
  }

  dispose(): void {
    this.disposed = true;
  }

  private rawRows(): InspectorRow[] {
    switch (this.activeTab) {
      case "window":
        return formatWindowRows(this.data);
      case "refs":
        return formatRefRows(this.data.refs);
    }
  }

  private filteredRows(): InspectorRow[] {
    if (this.activeTab === "window") return this.rawRows();
    return fuzzyFilter(this.rawRows(), this.input.getValue(), (row) => row.search);
  }

  private stepTab(delta: 1 | -1): void {
    const idx = WINDOW_TABS.findIndex((t) => t.id === this.activeTab);
    const next = WINDOW_TABS[(idx + delta + WINDOW_TABS.length) % WINDOW_TABS.length]!;
    this.setTab(next.id);
  }

  private moveSelection(delta: number, wrap: boolean): void {
    const total = this.filteredRows().length;
    if (total === 0) return;
    if (wrap) {
      this.selected = (((this.selected + delta) % total) + total) % total;
    } else {
      this.selected = Math.max(0, Math.min(total - 1, this.selected + delta));
    }
    this.onRender?.();
  }
}

export async function openWindowInspector(
  ctx: ExtensionContext,
  options: Omit<WindowInspectorOverlayOptions, "theme" | "onClose" | "onRender">,
): Promise<void> {
  if (!ctx.hasUI || typeof ctx.ui.custom !== "function") return;
  await ctx.ui.custom<void>((tui, theme, _kb, done) => {
    const overlay = new WindowInspectorOverlay({
      ...options,
      theme: theme as unknown as WindowTheme,
      onClose: () => {
        overlay.dispose();
        done(undefined);
      },
      onRender: () => tui.requestRender(),
    });
    overlay.focused = true;
    return overlay;
  });
}
