import { isAbsolute, resolve } from "node:path";

export interface StagedSlice {
	key: string;
	path: string;
	ref: string;
	text: string;
	bytes: number;
	ttlTurns: number;
}

const keyOf = (p: string, cwd?: string) => (isAbsolute(p) ? p : resolve(cwd ?? process.cwd(), p));

/**
 * Verbatim read text the model sees for a turn or two via ModelRoute.ephemeralTail, never written to history.
 * Evicted on a successful edit/write of that path, or after ttlTurns.
 */
export class EphemeralSliceStage {
	private readonly slices = new Map<string, StagedSlice>();
	constructor(private opts: { maxTotalBytes: number; ttlTurns: number }) {}

	configure(opts: { maxTotalBytes: number; ttlTurns: number }): void {
		this.opts = opts;
		this.enforce();
	}

	stage(o: { path: string; cwd?: string; ref: string; text: string }): boolean {
		const bytes = Buffer.byteLength(o.text, "utf8");
		if (bytes > this.opts.maxTotalBytes) return false;
		const key = keyOf(o.path, o.cwd);
		this.slices.delete(key);
		this.slices.set(key, { key, path: o.path, ref: o.ref, text: o.text, bytes, ttlTurns: this.opts.ttlTurns });
		this.enforce();
		return true;
	}

	evict(path: string, cwd?: string): boolean {
		return this.slices.delete(keyOf(path, cwd));
	}

	/** Call once per completed turn. */
	advanceTurn(): void {
		for (const [k, s] of this.slices) {
			if (s.ttlTurns <= 1) this.slices.delete(k);
			else s.ttlTurns -= 1;
		}
	}

	clear(): void {
		this.slices.clear();
	}

	list(): readonly StagedSlice[] {
		return [...this.slices.values()];
	}

	totalBytes(): number {
		let n = 0;
		for (const s of this.slices.values()) n += s.bytes;
		return n;
	}

	render(): string | undefined {
		if (this.slices.size === 0) return undefined;
		return [...this.slices.values()]
			.map((s) => `<narrow_working_slice path="${s.path}" ref="${s.ref}" ephemeral="true">\n${s.text}\n</narrow_working_slice>`)
			.join("\n\n");
	}

	private enforce(): void {
		let total = this.totalBytes();
		for (const [k, s] of this.slices) {
			if (total <= this.opts.maxTotalBytes) break;
			this.slices.delete(k);
			total -= s.bytes;
		}
	}
}
