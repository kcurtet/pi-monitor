/**
 * Stall detection and the watch's `stalled` flag (no pi, no Node I/O — the
 * one host API is `setTimeout`, as in `./watch-core.ts`): a watch with
 * `stallMs` arms one timer and re-arms it on every output line of the job;
 * when it fires — `stallMs` without a line — the watch reports how long the
 * job has been silent and the runtime decides (the notice). The flag is
 * this timer's state: up from the firing until the next line re-arms the
 * timer or the watch stops it. So it is raised once per silence, lowered by
 * any output the watch sees, and gone with the watch — a policy of the
 * watch (spec R6), not a fact of the job like `blocked` (`./blocked.ts`).
 */

export class StallTimer {
	private readonly stallMs: number;
	private readonly onStall: (silentMs: number) => void;
	private timer?: ReturnType<typeof setTimeout>;
	private since = 0;
	private stopped = false;
	private up = false;

	constructor(stallMs: number, onStall: (silentMs: number) => void) {
		this.stallMs = stallMs;
		this.onStall = onStall;
	}

	/** The watch's `stalled` flag: true from the firing until the next output line or `stop()`. */
	get stalled(): boolean {
		return this.up;
	}

	/** Arms the timer from now (the watch's start: a job silent from the start stalls `stallMs` in). */
	start(): void {
		this.touch();
	}

	/** An output line: the silence starts over and the previous silence's flag goes down. */
	touch(): void {
		if (this.stopped) return;
		this.up = false;
		if (this.timer) clearTimeout(this.timer);
		this.since = Date.now();
		this.timer = setTimeout(() => {
			this.timer = undefined;
			this.up = true;
			this.onStall(Date.now() - this.since);
		}, this.stallMs);
		this.timer.unref?.();
	}

	/** The watch ended: no detection, no flag after it. */
	stop(): void {
		this.stopped = true;
		this.up = false;
		if (this.timer) clearTimeout(this.timer);
		this.timer = undefined;
	}
}
