import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export interface NarrowTargetRef {
  provider: string;
  id: string;
}

export interface NarrowConfig {
  version: 2;
  /** Whether /narrow active-model virtualization and window management are enabled. */
  enabled: boolean;
  softCeilingTokens: number;
  hardCeilingTokens: number;
  /** UTF-8 bytes of whole exchanges overlapping the synthesis snapshot. */
  keepRecentBytes: number;
  keepTail: boolean;
  /** Output budget, including reasoning on models that count it. */
  synthesisMaxTokens: number;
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
  /** Capture per-turn foreground reasoning checkpoints off-wire and fold active-branch notes into swaps. */
  checkpoints: boolean;
  /** Last physical model wrapped by narrow/active so startup restores accurate capabilities. */
  lastTarget?: NarrowTargetRef;
}

export type ConfigInput = Partial<Omit<NarrowConfig, "version">> & {
  version?: 1 | 2;
  keepRecentTokens?: number;
  batonMaxTokens?: number;
  batonModel?: string;
  batonThinkingLevel?: string;
};

export const DEFAULT_CONFIG: NarrowConfig = {
  version: 2,
  enabled: true,
  softCeilingTokens: 136_000,
  keepRecentBytes: 120_000,
  hardCeilingTokens: 180_000,
  keepTail: true,
  synthesisMaxTokens: 8_192,
  spillEnabled: true,
  spillThresholdBytes: 6_144,
  readSpillThresholdBytes: 8_192,
  searchSpillThresholdBytes: 4_096,
  stageReadSlices: true,
  maxStageBytes: 49_152,
  sliceTtlTurns: 2,
  checkpoints: false,
};

export const SOFT_CEILING_STEPS = [64_000, 80_000, 96_000, 112_000, 136_000, 160_000, 192_000, 224_000, 256_000, 350_000, 500_000] as const;
export const TAIL_BYTES_STEPS = [16_384, 32_768, 65_536, 120_000, 131_072, 262_144, 524_288, 1_048_576] as const;
export const SYNTHESIS_STEPS = [1_024, 2_048, 4_096, 8_192, 16_384, 32_768] as const;
export const HARD_CEILING_STEPS = [112_000, 148_000, 164_000, 180_000, 210_000, 256_000, 320_000, 450_000, 650_000] as const;
export const SPILL_BYTES_STEPS = [2_048, 4_096, 6_144, 8_192, 12_288, 16_384, 32_768, 65_536] as const;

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

export function normalizeConfig(raw: ConfigInput | undefined): NarrowConfig {
  const src = raw ?? {};
  const softCeilingTokens = clampInt(src.softCeilingTokens, DEFAULT_CONFIG.softCeilingTokens, 16_000, 900_000);
  // V1 estimated four characters per token. Convert once, on the next settings save.
  const legacyBytes = typeof src.keepRecentTokens === "number" ? src.keepRecentTokens * 4 : undefined;
  const keepRecentBytes = clampInt(src.keepRecentBytes ?? legacyBytes, DEFAULT_CONFIG.keepRecentBytes, 0, 4_000_000);
  const hardCeilingTokens = Math.max(
    softCeilingTokens + 12_000,
    clampInt(src.hardCeilingTokens, DEFAULT_CONFIG.hardCeilingTokens, 28_000, 980_000),
  );
  const lastTarget =
    src.lastTarget &&
    typeof src.lastTarget.provider === "string" &&
    src.lastTarget.provider.trim() &&
    typeof src.lastTarget.id === "string" &&
    src.lastTarget.id.trim()
      ? { provider: src.lastTarget.provider.trim(), id: src.lastTarget.id.trim() }
      : undefined;

  return {
    version: 2,
    enabled: typeof src.enabled === "boolean" ? src.enabled : DEFAULT_CONFIG.enabled,
    softCeilingTokens,
    keepRecentBytes,
    hardCeilingTokens,
    keepTail: typeof src.keepTail === "boolean" ? src.keepTail : DEFAULT_CONFIG.keepTail,
    synthesisMaxTokens: clampInt(
      src.synthesisMaxTokens ?? (src.batonMaxTokens === 1_200 ? undefined : src.batonMaxTokens),
      DEFAULT_CONFIG.synthesisMaxTokens, 256, 65_536,
    ),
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
    checkpoints: typeof src.checkpoints === "boolean" ? src.checkpoints : DEFAULT_CONFIG.checkpoints,
    ...(lastTarget ? { lastTarget } : {}),
  };
}

export function loadConfig(path: string = defaultConfigPath()): NarrowConfig {
  try {
    if (!existsSync(path)) return { ...DEFAULT_CONFIG };
    const parsed = JSON.parse(readFileSync(path, "utf8")) as ConfigInput;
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
): { softCeilingTokens: number; hardCeilingTokens: number } {
  const limit = physicalContextWindow && physicalContextWindow > 0 ? physicalContextWindow : Infinity;
  return {
    softCeilingTokens: Math.min(config.softCeilingTokens, Math.floor(limit * 0.70)),
    hardCeilingTokens: Math.min(config.hardCeilingTokens, Math.floor(limit * 0.82)),
  };
}
