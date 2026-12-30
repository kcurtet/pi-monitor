/**
 * Drives the footer line (Node: one interval, no pi): renders the line
 * through an injected `render`, shows it through an injected sink and
 * refreshes it every `intervalMs` — but only while a job runs, since the
 * elapsed times are the only thing that moves by itself. Every other change
 * (a job started, nothing left to show) reaches the controller through
 * `refresh()`, which the runtime's owner calls when the set of jobs changes.
 * With nothing to show no status is set and no timer exists.
 */

import type { FooterLine } from "./footer.ts";

/** What the glue provides: the status API of pi, without pi. */
export interface FooterSink<Line = FooterLine> {
	/** Show the line (under the extension's one status key). */
	set(line: Line): void;
	/** Clear the status. */
	clear(): void;
}

/** A line the controller can time: the footer's, or the widget's (`./widget.ts`) — anything with a `running` count. */
export interface TimedLine {
	running: number;
}

export interface FooterControllerOptions<Line extends TimedLine = FooterLine> {
	/** The line right now; undefined when there is nothing to show. */
	render: () => Line | undefined;
	sink: FooterSink<Line>;
	/** Refresh period while a job runs (default 1 s, the spec's "every second"). */
	intervalMs?: number;
	/** Whether a shown line needs the interval (default: while `running > 0`). The widget ticks while shown: an ended job leaves on its own after the linger. */
	needsTimer?: (line: Line) => boolean;
}

export const FOOTER_INTERVAL_MS = 1_000;

export class FooterController<Line extends TimedLine = FooterLine> {
	private readonly options: FooterControllerOptions<Line>;
	private timer?: ReturnType<typeof setInterval>;
	private shown = false;

	constructor(options: FooterControllerOptions<Line>) {
		this.options = options;
	}

	/** A line is on display right now. */
	get active(): boolean {
		return this.shown;
	}

	/** Session start: render once. An empty runtime shows nothing and arms nothing. */
	start(): void {
		this.refresh();
	}

	/** The jobs may have changed: render now, then keep (or stop) refreshing as needed. */
	refresh(): void {
		const line = this.options.render();
		if (line === undefined) {
			this.stopTimer();
			if (this.shown) {
				this.shown = false;
				this.options.sink.clear();
			}
			return;
		}
		this.shown = true;
		this.options.sink.set(line);
		if (this.options.needsTimer?.(line) ?? line.running > 0) this.startTimer();
		else this.stopTimer();
	}

	/** Session shutdown: the status is cleared and nothing refreshes any more. Idempotent. */
	stop(): void {
		this.stopTimer();
		this.shown = false;
		this.options.sink.clear();
	}

	private startTimer(): void {
		if (this.timer) return;
		this.timer = setInterval(() => this.tick(), this.options.intervalMs ?? FOOTER_INTERVAL_MS);
		this.timer.unref?.(); // a display refresh never keeps the process alive
	}

	/**
	 * A failure in a tick is contained here: it cannot reach the caller (a
	 * timer), and an uncaught exception ends the whole pi session with
	 * `process.exit(1)` (pi 1.12.0, `interactive-mode.js`, the uncaughtException
	 * handler). The footer is display only — stop refreshing and clear it.
	 */
	private tick(): void {
		try {
			this.refresh();
		} catch {
			this.stopTimer();
			this.shown = false;
			try {
				this.options.sink.clear();
			} catch {
				// nothing left to do: the status API itself is failing
			}
		}
	}

	private stopTimer(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
	}
}
