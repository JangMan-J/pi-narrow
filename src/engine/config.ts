import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type BatonThinkingLevel = "off" | "minimal" | "low";

export interface NarrowTargetRef {
  provider: string;
  id: string;
}

export interface NarrowConfig {
  version: 1;
  /** Whether /narrow active-model virtualization and window management are enabled. */
  enabled: boolean;
  /** Token ceiling where background prose baton preparation starts (default: 136_000). */
  softCeilingTokens: number;
  /** Verbatim recent tail kept across baton swaps when keepTail is true (default: 30_000). */
  keepRecentTokens: number;
  /** Hard burst ceiling where zero-LLM deterministic fallback swaps immediately (default: 180_000). */
  hardCeilingTokens: number;
  /** True passes head: firstKeptId (keeps ~keepRecentTokens tail); false omits head (~4k clean baton). */
  keepTail: boolean;
  /**
   * Background prose baton helper spec:
   * - "<provider>/<modelId>" (default: "meta/muse-ember-1.0")
   * - "same" (active physical model)
   * - "auto" (cheapest/fastest chat model on the active provider, fallback to active)
   */
  batonModel: string;
  /** Thinking level for the background baton helper (default: "off"). */
  batonThinkingLevel: BatonThinkingLevel;
  /** Max output tokens for the prose baton digest (default: 1200). */
  batonMaxTokens: number;
  /** Enable pre-commit SQLite spilling of large tool outputs. */
  spillEnabled: boolean;
  /** Default byte threshold for general tool outputs (bash, MCP, etc. — default: 6144). */
  spillThresholdBytes: number;
  /** Byte threshold for read / file-content tools (default: 8192). */
  readSpillThresholdBytes: number;
  /** Byte threshold for search / directory tools (grep, find, ls — default: 4096). */
  searchSpillThresholdBytes: number;
  /** Stage verbatim code reads onto ModelRoute.ephemeralTail for 1–2 turns until edited. */
  stageReadSlices: boolean;
  /** Maximum total bytes staged in ephemeralTail at once (default: 49_152). */
  maxStageBytes: number;
  /** Turns an un-edited read slice remains in ephemeralTail (default: 2). */
  sliceTtlTurns: number;
  /** Last physical model wrapped by narrow/active so startup restores accurate capabilities. */
  lastTarget?: NarrowTargetRef;
}

export const DEFAULT_BATON_MODEL = "meta/muse-ember-1.0";

export const DEFAULT_CONFIG: NarrowConfig = {
  version: 1,
  enabled: true,
  softCeilingTokens: 136_000,
  keepRecentTokens: 30_000,
  hardCeilingTokens: 180_000,
  keepTail: true,
  batonModel: DEFAULT_BATON_MODEL,
  batonThinkingLevel: "off",
  batonMaxTokens: 1_200,
  spillEnabled: true,
  spillThresholdBytes: 6_144,
  readSpillThresholdBytes: 8_192,
  searchSpillThresholdBytes: 4_096,
  stageReadSlices: true,
  maxStageBytes: 49_152,
  sliceTtlTurns: 2,
};

export const SOFT_CEILING_STEPS = [64_000, 80_000, 96_000, 112_000, 136_000, 160_000, 192_000, 224_000, 256_000, 350_000, 500_000] as const;
export const TAIL_TOKENS_STEPS = [12_000, 20_000, 24_000, 30_000, 40_000, 48_000, 60_000, 80_000, 112_000] as const;
export const HARD_CEILING_STEPS = [112_000, 148_000, 164_000, 180_000, 210_000, 256_000, 320_000, 450_000, 650_000] as const;
export const SPILL_BYTES_STEPS = [2_048, 4_096, 6_144, 8_192, 12_288, 16_384, 32_768, 65_536] as const;
export const BATON_THINKING_STEPS: readonly BatonThinkingLevel[] = ["off", "minimal", "low"];

export function defaultAgentDir(env: Record<string, string | undefined> = process.env): string {
  const configured = env.PI_CODING_AGENT_DIR?.trim();
  if (configured) return configured;
  return join(homedir(), ".pi", "agent");
}

export function defaultConfigPath(env: Record<string, string | undefined> = process.env): string {
  return join(defaultAgentDir(env), "narrow.json");
}

export function defaultArtifactsDbPath(env: Record<string, string | undefined> = process.env): string {
  return join(defaultAgentDir(env), "narrow", "artifacts.sqlite");
}

export function defaultModelsStorePath(env: Record<string, string | undefined> = process.env): string {
  return join(defaultAgentDir(env), "models-store.json");
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.round(value)));
}

export function normalizeConfig(raw: Partial<NarrowConfig> | undefined): NarrowConfig {
  const src = raw ?? {};
  const softCeilingTokens = clampInt(src.softCeilingTokens, DEFAULT_CONFIG.softCeilingTokens, 16_000, 900_000);
  const keepRecentTokens = clampInt(
    src.keepRecentTokens,
    DEFAULT_CONFIG.keepRecentTokens,
    2_000,
    Math.max(4_000, softCeilingTokens - 8_000),
  );
  const hardCeilingTokens = Math.max(
    softCeilingTokens + 12_000,
    clampInt(src.hardCeilingTokens, DEFAULT_CONFIG.hardCeilingTokens, 28_000, 980_000),
  );
  const batonThinkingLevel: BatonThinkingLevel =
    src.batonThinkingLevel === "minimal" || src.batonThinkingLevel === "low" ? src.batonThinkingLevel : "off";
  const batonModel =
    typeof src.batonModel === "string" && src.batonModel.trim().length > 0
      ? src.batonModel.trim()
      : DEFAULT_CONFIG.batonModel;
  const lastTarget =
    src.lastTarget &&
    typeof src.lastTarget.provider === "string" &&
    src.lastTarget.provider.trim() &&
    typeof src.lastTarget.id === "string" &&
    src.lastTarget.id.trim()
      ? { provider: src.lastTarget.provider.trim(), id: src.lastTarget.id.trim() }
      : undefined;

  return {
    version: 1,
    enabled: typeof src.enabled === "boolean" ? src.enabled : DEFAULT_CONFIG.enabled,
    softCeilingTokens,
    keepRecentTokens,
    hardCeilingTokens,
    keepTail: typeof src.keepTail === "boolean" ? src.keepTail : DEFAULT_CONFIG.keepTail,
    batonModel,
    batonThinkingLevel,
    batonMaxTokens: clampInt(src.batonMaxTokens, DEFAULT_CONFIG.batonMaxTokens, 256, 8_192),
    spillEnabled: typeof src.spillEnabled === "boolean" ? src.spillEnabled : DEFAULT_CONFIG.spillEnabled,
    spillThresholdBytes: clampInt(src.spillThresholdBytes, DEFAULT_CONFIG.spillThresholdBytes, 1_024, 524_288),
    readSpillThresholdBytes: clampInt(
      src.readSpillThresholdBytes,
      DEFAULT_CONFIG.readSpillThresholdBytes,
      1_024,
      524_288,
    ),
    searchSpillThresholdBytes: clampInt(
      src.searchSpillThresholdBytes,
      DEFAULT_CONFIG.searchSpillThresholdBytes,
      1_024,
      524_288,
    ),
    stageReadSlices: typeof src.stageReadSlices === "boolean" ? src.stageReadSlices : DEFAULT_CONFIG.stageReadSlices,
    maxStageBytes: clampInt(src.maxStageBytes, DEFAULT_CONFIG.maxStageBytes, 4_096, 262_144),
    sliceTtlTurns: clampInt(src.sliceTtlTurns, DEFAULT_CONFIG.sliceTtlTurns, 1, 8),
    ...(lastTarget ? { lastTarget } : {}),
  };
}

export function loadConfig(path: string = defaultConfigPath()): NarrowConfig {
  try {
    if (!existsSync(path)) return { ...DEFAULT_CONFIG };
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<NarrowConfig>;
    return normalizeConfig(parsed);
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

export function saveConfig(path: string, config: NarrowConfig): void {
  const normalized = normalizeConfig(config);
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(normalized, null, 2)}\n`, "utf8");
  renameSync(tmp, path);
}

export function spillThresholdForTool(toolName: string, config: NarrowConfig): number {
  const lower = toolName.toLowerCase();
  if (lower === "read" || lower.endsWith("__jing_read") || lower.endsWith("_read_file")) {
    return config.readSpillThresholdBytes;
  }
  if (
    lower === "grep" ||
    lower === "find" ||
    lower === "ls" ||
    lower === "search_code" ||
    lower === "ast_search" ||
    lower.includes("search")
  ) {
    return config.searchSpillThresholdBytes;
  }
  return config.spillThresholdBytes;
}

/** Parse shorthand like "136k", "30k", "180000", "0.2m" into integer tokens. */
export function parseTokenCount(raw: string): number | undefined {
  const trimmed = raw.trim().toLowerCase().replace(/_/g, "");
  const match = /^(\d+(?:\.\d+)?)(k|m)?$/.exec(trimmed);
  if (!match) return undefined;
  const num = Number.parseFloat(match[1]!);
  if (!Number.isFinite(num) || num <= 0) return undefined;
  const mult = match[2] === "m" ? 1_000_000 : match[2] === "k" ? 1_000 : 1;
  return Math.round(num * mult);
}

export function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return Number.isInteger(m) ? `${m}M` : `${m.toFixed(1)}M`;
  }
  if (tokens >= 1_000) {
    const k = tokens / 1_000;
    return Number.isInteger(k) ? `${k}k` : `${k.toFixed(1)}k`;
  }
  return String(tokens);
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  if (bytes >= 1024) {
    const kib = bytes / 1024;
    return Number.isInteger(kib) ? `${kib} KiB` : `${kib.toFixed(1)} KiB`;
  }
  return `${bytes} B`;
}

/** Scale soft/hard ceilings safely when the active physical model has a smaller context window (e.g. 128k). */
export function effectiveWindowBounds(
  config: NarrowConfig,
  physicalContextWindow: number | undefined,
): { softCeilingTokens: number; hardCeilingTokens: number; keepRecentTokens: number } {
  if (!physicalContextWindow || physicalContextWindow <= 0) {
    return {
      softCeilingTokens: config.softCeilingTokens,
      hardCeilingTokens: config.hardCeilingTokens,
      keepRecentTokens: config.keepRecentTokens,
    };
  }
  const safeHard = Math.min(config.hardCeilingTokens, Math.max(24_000, Math.floor(physicalContextWindow * 0.82)));
  const safeSoft = Math.min(
    config.softCeilingTokens,
    Math.max(16_000, Math.min(safeHard - 8_000, Math.floor(physicalContextWindow * 0.7))));
  const safeTail = Math.min(config.keepRecentTokens, Math.max(4_000, Math.floor(safeSoft * 0.45)));
  return {
    softCeilingTokens: safeSoft,
    hardCeilingTokens: safeHard,
    keepRecentTokens: safeTail,
  };
}
