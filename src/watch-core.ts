/**
 * The lifecycle shared by every watch (pure bookkeeping under the ledger's
 * rule — no pi, no Node I/O; its one host API is `setTimeout`, the same rule
 * as `./stall-timer.ts`; no delivery): pending lines with the drop-oldest
 * cap, the batching of events notices, the optional deadline and the single
 * final notice, whose lines are the last ones the watch saw, delivered or not.
 * The glue supplies `deliver` (format + send); bash watches get their lines
 * from `./bash-watch.ts`, ws watches from the glue's WebSocket handler.
 *
 * Batching is a debounce with a max-wait (spec R5 / D7): an events notice
 * goes out `flushMs` (2 s) after the last new line, and at the latest
 * `maxWaitMs` (30 s) after the first pending one — so a burst is one notice
 * and a continuous stream is one notice per max-wait, never silence.
 */

import { EventBuffer } from "./event-buffer.ts";
import type { NoticeStats } from "./notice.ts";
import type { LogPaths } from "./paths.ts";
import { FLUSH_INTERVAL_MS, MAX_WAIT_MS } from "./policy.ts";

export interface Notice {
	watch: WatchCore;
	/** The lines this notice carries. */
	lines: string[];
	isFinal: boolean;
	/** `exited …` / `deadline` / `error` / `socket closed` …; `blocked` for the blocked notice (not final). */
	reason: string | undefined;
	/** The marker's question (`blocked` notices). */
	question?: string;
	/** How long the job has been silent (`stalled` notices). */
	silentMs?: number;
}

export interface WatchCoreOptions {
	id: string;
	description: string;
	kind: "bash" | "ws";
	/** Log files of a bash watch; every notice names them. */
	logs?: LogPaths;
	/** The job's pid (bash watches), named in the deadline notice. */
	pid?: number;
	/** Events debounce (default `FLUSH_INTERVAL_MS`): the notice goes out this long after the last new line. */
	flushMs?: number;
	/** Max-wait (default `MAX_WAIT_MS`): the notice goes out at the latest this long after the first pending line. */
	maxWaitMs?: number;
	/** Quiet policy: no `events` notices and no buffer — a line only counts and joins the tail the final notice carries (`./event-buffer.ts`). */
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
	private readonly maxWaitMs: number;
	private readonly untilExit: boolean;
	private readonly deliver: WatchCoreOptions["deliver"];
	private readonly onEnded: WatchCoreOptions["onEnded"];
	private flushTimer?: ReturnType<typeof setTimeout>;
	private maxWaitTimer?: ReturnType<typeof setTimeout>;
	private deadlineTimer?: ReturnType<typeof setTimeout>;

	constructor(options: WatchCoreOptions) {
		this.id = options.id;
		this.description = options.description;
		this.kind = options.kind;
		this.logs = options.logs;
		this.pid = options.pid;
		this.flushMs = options.flushMs ?? FLUSH_INTERVAL_MS;
		this.maxWaitMs = options.maxWaitMs ?? MAX_WAIT_MS;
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
	 * `untilExit` the line only counts and joins the tail — it never enters the
	 * buffer, so nothing is scheduled and nothing can be dropped; the final
	 * notice carries the tail.
	 */
	push(line: string, keep = false): void {
		if (this.closed) return;
		if (this.untilExit) {
			this.events.record(line);
			return;
		}
		this.events.push(line, keep);
		this.scheduleFlush();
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

	/** Deliver the pending lines now (either batching timer calls this; the deadline and the exit finalize instead). */
	flush(): void {
		this.clearFlushTimers();
		if (this.closed || this.events.pending.length === 0) return;
		const lines = this.events.drain();
		this.deliver({ watch: this, lines, isFinal: false, reason: undefined });
	}

	/**
	 * The stalled notice (not final, not batched): the job side detected the
	 * silence (`stallMs`) and the runtime raised the job's flag — once per
	 * silent period; ignored once the watch has ended.
	 */
	stalled(silentMs: number): void {
		if (this.closed) return;
		this.deliver({ watch: this, lines: [], isFinal: false, reason: "stalled", silentMs });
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
		const lines = this.events.tailLines(); // the tail, not the buffer: a line delivered as an event is repeated, a burst's head is in the log
		this.events.drain(); // nothing waits once the notice went out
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

	/** Debounce: every new line re-arms the flush timer; the max-wait timer runs once per batch, from its first line. */
	private scheduleFlush(): void {
		// `untilExit` here is the invariant itself, not dead code: under a quiet watch `push()` returns before scheduling, and this guard keeps "a quiet watch never flushes" true whatever schedules a flush later.
		if (this.closed || this.untilExit) return;
		if (this.flushTimer) clearTimeout(this.flushTimer);
		this.flushTimer = setTimeout(() => this.flush(), this.flushMs);
		this.flushTimer.unref?.();
		if (!this.maxWaitTimer) {
			this.maxWaitTimer = setTimeout(() => this.flush(), this.maxWaitMs);
			this.maxWaitTimer.unref?.();
		}
	}

	private clearFlushTimers(): void {
		if (this.flushTimer) clearTimeout(this.flushTimer);
		this.flushTimer = undefined;
		if (this.maxWaitTimer) clearTimeout(this.maxWaitTimer);
		this.maxWaitTimer = undefined;
	}

	private clearTimers(): void {
		if (this.deadlineTimer) clearTimeout(this.deadlineTimer);
		this.deadlineTimer = undefined;
		this.clearFlushTimers();
	}
}
