export const WINDOW_W = 128;
export const FRAME_ROWS = 10;
const NOTE_GAP = 2;
const TITLE_GAP = 3;

export const KEYS = {
  pageUp: ["shift+up", "pageUp"],
  pageDown: ["shift+down", "pageDown"],
  nextTab: ["tab"],
  prevTab: ["shift+tab"],
  sort: ["ctrl+s"],
  detail: ["ctrl+d"],
  reset: ["ctrl+r"],
  clearTab: ["ctrl+x"],
  mark: ["ctrl+f"],
} as const;

export interface Measure {
  width(text: string): number;
  truncate(text: string, width: number): string;
}

export interface FrameStyle {
  accent(text: string): string;
  bold(text: string): string;
  border(text: string): string;
}

export type SortDir = "asc" | "desc";

export function sortArrow(dir: SortDir): "▲" | "▼" {
  return dir === "desc" ? "▼" : "▲";
}

export interface FrameSort {
  label: string;
  maxLabelWidth?: number;
}

export interface FrameParts {
  title: string;
  badge?: string;
  tabs: string;
  sort?: FrameSort;
  input?: string;
  header: string;
  rows: string[];
  rowsCount?: number;
  status: string;
  keys: string;
}

export function contentWidth(termWidth: number, rightColsW: number): number {
  if (termWidth <= WINDOW_W) return termWidth;
  return Math.max(WINDOW_W, Math.ceil((termWidth + rightColsW) / 2));
}

export function spread(left: string, right: string, width: number, measure: Measure): string | undefined {
  const gap = width - measure.width(left) - measure.width(right) - NOTE_GAP;
  return gap >= NOTE_GAP ? left + " ".repeat(gap) + right : undefined;
}

export function windowStart(selected: number, total: number, rows = FRAME_ROWS): number {
  if (total <= rows) return 0;
  return Math.max(0, Math.min(selected - Math.floor(rows / 2), total - rows));
}

export interface TabBarStyle {
  active(text: string): string;
  inactive(text: string): string;
  sep(text: string): string;
  overflow(text: string): string;
}

/**
 * Sliding tab bar (`<< Tab │ Tab │ Tab >>`) from `pi-ui-template/panel-render.ts`
 * so long tab lists never clip mid-label.
 */
export function renderTabBar(
  labels: readonly string[],
  activeIndex: number,
  maxWidth: number,
  style: TabBarStyle,
  measure: Measure,
): string {
  if (labels.length === 0 || maxWidth <= 0) return "";
  const at = Math.max(0, Math.min(activeIndex, labels.length - 1));
  const sepW = 3; // " │ "
  const arrowW = 3; // "<< " / " >>"

  const fits = (lo: number, hi: number): boolean => {
    let used = (lo > 0 ? arrowW : 0) + (hi < labels.length - 1 ? arrowW : 0);
    for (let i = lo; i <= hi; i++) {
      used += measure.width(labels[i]!) + (i > lo ? sepW : 0);
    }
    return used <= maxWidth;
  };

  let lo = 0;
  let hi = labels.length - 1;
  while (hi > at && !fits(lo, hi)) hi--;
  while (lo < at && !fits(lo, hi)) lo++;
  while (hi + 1 < labels.length && fits(lo, hi + 1)) hi++;
  while (lo > 0 && fits(lo - 1, hi)) lo--;

  const parts: string[] = [];
  for (let i = lo; i <= hi; i++) {
    const label = labels[i]!;
    parts.push(i === at ? style.active(label) : style.inactive(label));
  }
  const left = lo > 0 ? style.overflow("<< ") : "";
  const right = hi < labels.length - 1 ? style.overflow(" >>") : "";
  return measure.truncate(`${left}${parts.join(style.sep(" │ "))}${right}`, maxWidth);
}

function titleLine(p: FrameParts, termWidth: number, style: FrameStyle, measure: Measure): string {
  if (termWidth < 4) return measure.truncate(style.accent("─".repeat(Math.max(0, termWidth))), termWidth);
  const head = `╭─ ${p.title} `;
  const badge = p.badge ? ` ${p.badge} ` : undefined;
  let sort: string | undefined;
  if (p.sort) {
    const pad = Math.max(0, (p.sort.maxLabelWidth ?? 0) - measure.width(p.sort.label));
    sort = ` Sort: ${p.sort.label}${" ".repeat(pad)} `;
  }
  const options: (string | undefined)[][] = [[badge, sort], [badge], [sort], []];
  for (const option of options) {
    const notes = option.filter((n): n is string => n !== undefined);
    if (option.length > 0 && notes.length !== option.length) continue;
    const notesW = notes.reduce((sum, n) => sum + measure.width(n), 0) + notes.length;
    const fill = termWidth - measure.width(head) - notesW - 1;
    if (notes.length > 0 && fill < TITLE_GAP) continue;
    if (fill < 0) continue;
    const line =
      style.accent("╭─ ") +
      style.bold(p.title) +
      style.accent(" " + "─".repeat(fill)) +
      notes.map((n) => n + style.accent("─")).join("") +
      style.accent("╮");
    return measure.truncate(line, termWidth);
  }
  return measure.truncate(style.accent(`╭${"─".repeat(termWidth - 2)}╮`), termWidth);
}

export function frameLines(p: FrameParts, width: number, termWidth: number, style: FrameStyle, measure: Measure): string[] {
  const rowCount = Math.max(0, p.rowsCount ?? FRAME_ROWS);
  if (termWidth < 4) {
    const text = (line: string) => measure.truncate(line, termWidth);
    const rule = style.border("─".repeat(Math.max(0, termWidth)));
    const rows = Array.from({ length: rowCount }, (_, i) => text(p.rows[i] ?? ""));
    return [
      titleLine(p, termWidth, style, measure),
      text(p.tabs),
      rule,
      ...(p.input !== undefined ? [text(p.input)] : []),
      text(p.header),
      ...rows,
      text(p.status),
      rule,
      text(p.keys),
      style.accent("─".repeat(Math.max(0, termWidth))),
    ];
  }

  const innerW = Math.max(1, termWidth - 4);
  const contentLimit = Math.min(Math.max(1, width), innerW);
  const boxRow = (line: string) => {
    const clipped = measure.truncate(line, contentLimit);
    const pad = " ".repeat(Math.max(0, innerW - measure.width(clipped)));
    return `${style.border("│")} ${clipped}${pad} ${style.border("│")}`;
  };
  const divider = style.border(`├${"─".repeat(termWidth - 2)}┤`);
  const bottom = style.accent(`╰${"─".repeat(termWidth - 2)}╯`);
  const rows = Array.from({ length: rowCount }, (_, i) => boxRow(p.rows[i] ?? ""));
  return [
    titleLine(p, termWidth, style, measure),
    boxRow(p.tabs),
    divider,
    ...(p.input !== undefined ? [boxRow(p.input)] : []),
    boxRow(p.header),
    ...rows,
    boxRow(p.status),
    divider,
    boxRow(p.keys),
    bottom,
  ];
}
