/**
 * Stall detection, Node only (one unref'd timer; no pi): a watch with
 * `stallMs` arms one and re-arms it on every output line of the job; when it
 * fires — `stallMs` without a line — the watch reports how long the job has
 * been silent and the runtime decides (the job's flag, the notice). One
 * firing per silence: the timer stays idle until the next line re-arms it.
 */

export class StallTimer {
	private readonly stallMs: number;
	private readonly onStall: (silentMs: number) => void;
	private timer?: ReturnType<typeof setTimeout>;
	private since = 0;
	private stopped = false;

	constructor(stallMs: number, onStall: (silentMs: number) => void) {
		this.stallMs = stallMs;
		this.onStall = onStall;
	}

	/** Arms the timer from now (the watch's start: a job silent from the start stalls `stallMs` in). */
	start(): void {
		this.touch();
	}

	/** An output line: the silence starts over. */
	touch(): void {
		if (this.stopped) return;
		if (this.timer) clearTimeout(this.timer);
		this.since = Date.now();
		this.timer = setTimeout(() => {
			this.timer = undefined;
			this.onStall(Date.now() - this.since);
		}, this.stallMs);
		this.timer.unref?.();
	}

	/** The watch ended: no detection after it. */
	stop(): void {
		this.stopped = true;
		if (this.timer) clearTimeout(this.timer);
		this.timer = undefined;
	}
}
