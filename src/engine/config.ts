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
  /** Optional explicit hard ceiling; when absent it is derived from soft and the live model window. */
  hardCeilingTokens?: number;
  /** Token budget of whole exchanges overlapping the synthesis snapshot. */
  keepRecentTokens: number;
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
  /** Byte ceiling for the spilled-artifact store; oldest uncited artifacts prune past it. */
  spillRetentionBytes: number;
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
  /** Legacy byte overlap; converted to tokens at four bytes per token. */
  keepRecentBytes?: number;
  keepRecentTokens?: number;
  /** Legacy independent hard ceiling; hard is now derived from soft and the model window. */
  hardCeilingTokens?: number;
  batonMaxTokens?: number;
  batonModel?: string;
  batonThinkingLevel?: string;
};

export const DEFAULT_CONFIG: NarrowConfig = {
  version: 2,
  enabled: true,
  softCeilingTokens: 136_000,
  keepRecentTokens: 30_000,
  keepTail: true,
  synthesisMaxTokens: 8_192,
  spillEnabled: true,
  spillThresholdBytes: 6_144,
  readSpillThresholdBytes: 8_192,
  searchSpillThresholdBytes: 4_096,
  spillRetentionBytes: 64 * 1024 * 1024,
  maxStageBytes: 49_152,
  sliceTtlTurns: 2,
  checkpoints: true,
};

/** Soft ladder spans this fraction of the model window, lowest to highest. */
const SOFT_MIN_FRACTION = 0.05;
const SOFT_MAX_FRACTION = 0.7;
const SOFT_STEP_COUNT = 9;
/** Hard/soft multiplier at the lowest and highest soft step; quadratic decay between. */
const HARD_RATIO_LOW = 1.25;
const HARD_RATIO_HIGH = 1.1;

export const TAIL_TOKEN_STEPS = [4_000, 8_000, 16_000, 32_000, 64_000, 128_000, 256_000] as const;
export const SYNTHESIS_STEPS = [1_024, 2_048, 4_096, 8_192, 16_384, 32_768] as const;
export const SPILL_BYTES_STEPS = [2_048, 4_096, 6_144, 8_192, 12_288, 16_384, 32_768, 65_536] as const;
export const SPILL_RETENTION_STEPS = [8, 16, 32, 64, 128, 256].map((m) => m * 1024 * 1024) as readonly number[];

/** Geometric soft-ceiling ladder scaled to the live model window: 0.05×ctx up to 0.70×ctx. */
export function softCeilingSteps(contextWindow: number): number[] {
  const ctx = contextWindow > 0 ? contextWindow : 1_000_000;
  const lo = ctx * SOFT_MIN_FRACTION;
  const hi = ctx * SOFT_MAX_FRACTION;
  const ratio = (hi / lo) ** (1 / (SOFT_STEP_COUNT - 1));
  return Array.from({ length: SOFT_STEP_COUNT }, (_, i) => Math.round((lo * ratio ** i) / 1000) * 1000);
}

/** Hard/soft multiplier: quadratic decay from 1.25 at the lowest soft step to 1.1 at the highest. */
export function hardRatioFor(softTokens: number, contextWindow: number): number {
  const steps = softCeilingSteps(contextWindow);
  const lo = steps[0]!;
  const hi = steps[steps.length - 1]!;
  const t = hi > lo ? Math.max(0, Math.min(1, (softTokens - lo) / (hi - lo))) : 0;
  const decay = (1 - t) ** 2;
  return HARD_RATIO_HIGH + (HARD_RATIO_LOW - HARD_RATIO_HIGH) * decay;
}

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
  const hardCeilingTokens = typeof src.hardCeilingTokens === "number" && Number.isFinite(src.hardCeilingTokens)
    ? Math.max(Math.ceil(softCeilingTokens * HARD_RATIO_HIGH), Math.round(src.hardCeilingTokens))
    : undefined;
  const legacyTokens = typeof src.keepRecentBytes === "number" ? Math.round(src.keepRecentBytes / 4) : undefined;
  const keepRecentTokens = clampInt(src.keepRecentTokens ?? legacyTokens, DEFAULT_CONFIG.keepRecentTokens, 0, 1_000_000);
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
    ...(hardCeilingTokens !== undefined ? { hardCeilingTokens } : {}),
    keepRecentTokens,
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
    spillRetentionBytes: clampInt(src.spillRetentionBytes, DEFAULT_CONFIG.spillRetentionBytes, 1024 * 1024, 1024 * 1024 * 1024),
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
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

/** Soft clamped to 70% of the live window; hard derived from soft by the quadratic-decay multiplier. */
export function effectiveWindowBounds(
  config: NarrowConfig,
  physicalContextWindow: number | undefined,
): { softCeilingTokens: number; hardCeilingTokens: number } {
  const ctx = physicalContextWindow && physicalContextWindow > 0 ? physicalContextWindow : 1_000_000;
  const soft = Math.min(config.softCeilingTokens, Math.floor(ctx * SOFT_MAX_FRACTION));
  return {
    softCeilingTokens: soft,
    hardCeilingTokens: Math.min(config.hardCeilingTokens ?? Math.round(soft * hardRatioFor(soft, ctx)), Math.floor(ctx * 0.82)),
  };
}
