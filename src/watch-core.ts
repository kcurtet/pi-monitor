/**
 * The lifecycle shared by every watch (pure bookkeeping: no timers beyond its
 * own, no delivery): pending lines with the drop-oldest cap, the 2 s batching
 * of events notices, the optional deadline and the single final notice.
 * The glue supplies `deliver` (format + send); bash watches get their lines
 * from `./bash-watch.ts`, ws watches from the glue's WebSocket handler.
 */

import { EventBuffer } from "./event-buffer.ts";
import type { NoticeStats } from "./notice.ts";
import type { LogPaths } from "./paths.ts";
import { FLUSH_INTERVAL_MS } from "./policy.ts";

export interface Notice {
	watch: WatchCore;
	/** The lines this notice carries. */
	lines: string[];
	isFinal: boolean;
	/** `exited …` / `deadline` / `error` / `socket closed` …; `blocked` for the blocked notice (not final). */
	reason: string | undefined;
	/** The marker's question (`blocked` notices). */
	question?: string;
}

export interface WatchCoreOptions {
	id: string;
	description: string;
	kind: "bash" | "ws";
	/** Log files of a bash watch; every notice names them. */
	logs?: LogPaths;
	/** The job's pid (bash watches), named in the deadline notice. */
	pid?: number;
	/** Events batching interval (default `FLUSH_INTERVAL_MS`). */
	flushMs?: number;
	/** Quiet policy: no `events` notices — the lines still fill the buffer for the final notice. */
	untilExit?: boolean;
	/** Formats and sends a notice. */
	deliver: (notice: Notice) => void;
	/** Called once, after the final notice, when the watch must be forgotten. */
	onEnded?: (watch: WatchCore) => void;
}

export class WatchCore {
	readonly id: string;
	readonly description: string;
	readonly kind: "bash" | "ws";
	readonly logs: LogPaths | undefined;
	readonly pid: number | undefined;
	readonly startedAt = Date.now();
	readonly events = new EventBuffer();
	closed = false;
	/** Why the watch ended (the final notice's reason, or the one given to `dispose`). */
	endReason: string | undefined;
	private readonly flushMs: number;
	private readonly untilExit: boolean;
	private readonly deliver: WatchCoreOptions["deliver"];
	private readonly onEnded: WatchCoreOptions["onEnded"];
	private flushTimer?: ReturnType<typeof setTimeout>;
	private deadlineTimer?: ReturnType<typeof setTimeout>;

	constructor(options: WatchCoreOptions) {
		this.id = options.id;
		this.description = options.description;
		this.kind = options.kind;
		this.logs = options.logs;
		this.pid = options.pid;
		this.flushMs = options.flushMs ?? FLUSH_INTERVAL_MS;
		this.untilExit = options.untilExit === true;
		this.deliver = options.deliver;
		this.onEnded = options.onEnded;
	}

	get stats(): NoticeStats {
		return { eventCount: this.events.eventCount, dropped: this.events.dropped };
	}

	get pendingCount(): number {
		return this.events.pending.length;
	}

	/**
	 * One output line becomes one event; ignored once the watch has ended.
	 * `keep` exempts it from the overflow cap (a blocked marker). With
	 * `untilExit` the line only joins the buffer: the final notice carries it.
	 */
	push(line: string, keep = false): void {
		if (this.closed) return;
		this.events.push(line, keep);
		if (!this.untilExit) this.scheduleFlush();
	}

	/**
	 * The blocked notice: delivered at once (not batched, not final — the watch
	 * goes on and still reports the exit or the deadline). The job side decides
	 * when (it owns the flag, once per silent period); ignored once the watch
	 * has ended.
	 */
	blocked(question: string, line: string): void {
		if (this.closed) return;
		this.deliver({ watch: this, lines: [line], isFinal: false, reason: "blocked", question });
	}

	/** Deliver the pending lines now (the 2 s batch timer calls this). */
	flush(): void {
		if (this.flushTimer) {
			clearTimeout(this.flushTimer);
			this.flushTimer = undefined;
		}
		if (this.closed || this.events.pending.length === 0) return;
		const lines = this.events.drain();
		this.deliver({ watch: this, lines, isFinal: false, reason: undefined });
		this.scheduleFlush();
	}

	/** `onExpire` when the deadline passes; `ms` ≤ 0 arms nothing. */
	armDeadline(ms: number, onExpire: () => void): void {
		if (ms <= 0 || this.deadlineTimer) return;
		this.deadlineTimer = setTimeout(onExpire, ms);
		this.deadlineTimer.unref?.();
	}

	/** The one final notice; afterwards the watch is closed and forgotten. */
	finalize(reason: string): void {
		if (this.closed) return;
		this.closed = true;
		this.endReason = reason;
		this.clearTimers();
		const lines = this.events.drain();
		this.deliver({ watch: this, lines, isFinal: true, reason });
		this.onEnded?.(this);
	}

	/** End without any notice (monitor_stop, session shutdown); the watch is forgotten all the same. */
	dispose(reason = "detached"): void {
		if (this.closed) return;
		this.closed = true;
		this.endReason = reason;
		this.clearTimers();
		this.onEnded?.(this);
	}

	private scheduleFlush(): void {
		if (this.closed || this.flushTimer) return;
		this.flushTimer = setTimeout(() => this.flush(), this.flushMs);
		this.flushTimer.unref?.();
	}

	private clearTimers(): void {
		if (this.deadlineTimer) clearTimeout(this.deadlineTimer);
		this.deadlineTimer = undefined;
		if (this.flushTimer) clearTimeout(this.flushTimer);
		this.flushTimer = undefined;
	}
}
