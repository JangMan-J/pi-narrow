import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { SynthesisEvent } from "../engine/baton.ts";

type Phase = SynthesisEvent["kind"] | "monitoring" | "paused" | "fallback" | `epoch ${number}`;

const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/** Only repaint cached text on a tick. No session projection, storage or model lookups. */
export class NarrowStatus {
	private timer?: ReturnType<typeof setInterval>;
	private ui?: ExtensionUIContext;
	private window = "";
	private phase: Phase = "monitoring";
	private started = 0;
	private frame = 0;

	update(ui: ExtensionUIContext, window: string, phase = this.phase) {
		this.ui = ui;
		this.window = window;
		this.setPhase(phase);
	}

	get holding() { return this.phase === "held"; }

	setPhase(phase: Phase) {
		this.phase = phase;
		if (!this.ui) return;
		if (phase === "started" && !this.timer) {
			this.started = Date.now();
			this.frame = 0;
			this.timer = setInterval(() => {
				this.frame = (this.frame + 1) % FRAMES.length;
				this.paint();
			}, 120);
			this.timer.unref?.();
		} else if (phase !== "started" && this.timer) {
			clearInterval(this.timer);
			this.timer = undefined;
		}
		this.paint();
	}

	private paint() {
		if (!this.ui) return;
		const phase = this.timer
			? `${FRAMES[this.frame]} synthesizing ${Math.floor((Date.now() - this.started) / 1000)}s`
			: this.phase === "ready" ? "ready · awaiting boundary" : this.phase;
		const warning = ["paused", "failed", "held", "discarded", "fallback"].includes(this.phase);
		const label = this.window ? `Narrow ${this.window} · ` : "Narrow ";
		try {
			this.ui.setStatus("pi-narrow", this.ui.theme.fg(warning ? "warning" : "accent", label + phase));
		} catch {
			// A disappearing footer cannot strand a timer or stop a fork.
			this.ui = undefined;
			this.close();
		}
	}

	close() {
		clearInterval(this.timer);
		this.timer = undefined;
		try {
			this.ui?.setStatus("pi-narrow", undefined);
		} catch {
			// Pi may already have disposed the UI.
		}
		this.ui = undefined;
	}
}
