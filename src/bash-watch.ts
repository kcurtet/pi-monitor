/**
 * A watch on a bash job (Node only, no pi): the job's lines (`./bash-job.ts`
 * reads its logs for its whole life) feed the watch core, which batches them
 * and turns exit / deadline / stop into the core's single final notice. The
 * glue only supplies `deliver`.
 *
 * A watch is a subscription to a job, not the job's owner: `createBashWatch`
 * starts a job and watches it (what `monitor` does); `watchBashJob` watches a
 * job that already runs, from its current output (what `monitor_attach`
 * does). Both end at the deadline and leave the job running; only
 * `BashJob.kill()` ends the job.
 *
 * Notice lines: stdout lines as written; stderr lines prefixed `[stderr] `
 * (the tag is applied here, where the two streams are merged into one). A
 * `::monitor-blocked::` marker line is never dropped by the overflow cap.
 *
 * Quiet policy (`./policy.ts`): with `notifyOn`, only the lines matching it
 * (the raw line, before the tag) become events — the log files keep them all.
 * With `untilExit` the core sends no events notices: the lines wait for the
 * final one (`./watch-core.ts`). With `stallMs` the watch measures the job's
 * silence (`./stall-timer.ts`) — every output line resets it, matching or
 * not — and reports a stall to the runtime (`onStall`), which decides. The
 * `stalled` flag is this watch's (`stalled`), not the job's: it goes with
 * the watch.
 */

import { startBashJob, type BashJob, type JobStream } from "./bash-job.ts";
import { markerQuestion } from "./blocked.ts";
import { exitReason } from "./notice.ts";
import type { LogPaths } from "./paths.ts";
import { isEventLine, type QuietPolicy } from "./policy.ts";
import { StallTimer } from "./stall-timer.ts";
import { WatchCore, type WatchCoreOptions } from "./watch-core.ts";

export const STDERR_TAG = "[stderr]";

export interface BashWatchOptions {
	id: string;
	description: string;
	command: string;
	/** Watch deadline in ms; 0 = none (persistent). Expiry ends the watch, never the job. */
	timeoutMs: number;
	/** The shell that runs `command` (`<shell> -c <command>`); default `/bin/sh`. */
	shell?: string;
	/** Where the two log files go (default: `<agent dir>/pi-monitor`). */
	logDirectory?: string;
	/** Log polling interval of the job (default `DEFAULT_POLL_MS`). */
	pollMs?: number;
	/** Events debounce (default `FLUSH_INTERVAL_MS`). */
	flushMs?: number;
	/** Max-wait of the events debounce (default `MAX_WAIT_MS`). */
	maxWaitMs?: number;
	/** The quiet part of the watch policy (`notifyOn`, `untilExit`, `stallMs`); absent = every line is an event, no stall detection. */
	quiet?: QuietPolicy;
	/** `stallMs` of silence from the job: the runtime decides (the notice; the flag is the watch's). */
	onStall?: (silentMs: number) => void;
	/** SIGKILL follows SIGTERM after this long (default `KILL_ESCALATE_MS`). */
	escalateMs?: number;
	deliver: WatchCoreOptions["deliver"];
	onEnded?: WatchCoreOptions["onEnded"];
	/** The job's exit, reported even after this watch ended (the runtime records it). */
	onExit?: (exit: { code: number | null; signal: string | null }) => void;
}

export interface BashWatchAttachOptions {
	job: BashJob;
	id: string;
	description: string;
	/** Watch deadline in ms; 0 = none (persistent). */
	timeoutMs: number;
	/** Events debounce (default `FLUSH_INTERVAL_MS`). */
	flushMs?: number;
	/** Max-wait of the events debounce (default `MAX_WAIT_MS`). */
	maxWaitMs?: number;
	/** The quiet part of the watch policy (`notifyOn`, `untilExit`, `stallMs`); absent = every line is an event, no stall detection. */
	quiet?: QuietPolicy;
	/** `stallMs` of silence from the job: the runtime decides (the notice; the flag is the watch's). */
	onStall?: (silentMs: number) => void;
	deliver: WatchCoreOptions["deliver"];
	onEnded?: WatchCoreOptions["onEnded"];
}

export interface BashWatch {
	readonly core: WatchCore;
	readonly job: BashJob;
	/** 0 when the job could not be spawned. */
	readonly pid: number;
	readonly pgid: number;
	readonly logs: LogPaths;
	/** The watch's `stalled` flag (policy `stallMs`): up after `stallMs` of silence, down with the next output line, down for good once the watch ended. */
	readonly stalled: boolean;
	/** The job exited: deliver what is on disk, then the one exit notice. */
	exit(code: number | null, signal: string | null): void;
	/** End the watch without any notice (monitor_stop); the reason is kept for `onEnded`. */
	end(reason: string): void;
	/** The job is being killed for `reason` (its TTL): what is on disk joins one final notice that says so. */
	exitKilled(reason: string): void;
	/** Session shutdown: end the watch silently and kill the job's group. */
	dispose(): void;
}

/** `monitor`: start the job, then watch it from the first byte it writes. */
export function createBashWatch(options: BashWatchOptions): BashWatch {
	let watch: BashWatch | undefined;
	const job = startBashJob({
		id: options.id,
		command: options.command,
		shell: options.shell,
		logDirectory: options.logDirectory,
		pollMs: options.pollMs,
		escalateMs: options.escalateMs,
		onError: (message) => {
			watch?.core.push(`[spawn error] ${message}`);
			watch?.core.finalize("error");
		},
	});
	watch = watchBashJob({
		job,
		id: options.id,
		description: options.description,
		timeoutMs: options.timeoutMs,
		flushMs: options.flushMs,
		maxWaitMs: options.maxWaitMs,
		quiet: options.quiet,
		onStall: options.onStall,
		deliver: options.deliver,
		onEnded: options.onEnded,
	});
	if (job.pgid > 0) job.onExit((exit) => options.onExit?.(exit));
	return watch;
}

/**
 * `monitor_attach`: a new watch on a running job. It starts at the job's
 * current output — nothing is replayed — and ends with the job's exit notice
 * or at the deadline.
 */
export function watchBashJob(options: BashWatchAttachOptions): BashWatch {
	const { job } = options;
	const quiet = options.quiet;
	const logs = job.logs;
	let unsubscribeExit: (() => void) | undefined;
	let unsubscribeLines: (() => void) | undefined;
	const stall = quiet && quiet.stallMs > 0 ? new StallTimer(quiet.stallMs, (silentMs) => options.onStall?.(silentMs)) : undefined;

	function pushLine(line: string, stream: JobStream): void {
		if (!line.trim()) return; // a blank line is not output: no event, and no end of a silence
		stall?.touch();
		if (quiet && !isEventLine(quiet, line)) return; // not an event under the policy; it is on disk all the same
		core.push(stream === "stderr" ? `${STDERR_TAG} ${line}` : line, markerQuestion(line) !== undefined);
	}

	const core = new WatchCore({
		id: options.id,
		description: options.description,
		kind: "bash",
		logs,
		pid: job.pid,
		flushMs: options.flushMs,
		maxWaitMs: options.maxWaitMs,
		untilExit: quiet?.untilExit,
		deliver: options.deliver,
		onEnded: (watch) => {
			unsubscribeExit?.();
			unsubscribeLines?.();
			stall?.stop(); // the detection lives with the watch
			options.onEnded?.(watch);
		},
	});

	const watch: BashWatch = {
		core,
		job,
		get pid() {
			return job.pid;
		},
		get pgid() {
			return job.pgid;
		},
		logs,
		get stalled() {
			return stall?.stalled ?? false;
		},
		exit(code, signal) {
			if (core.closed) return;
			job.pollNow(); // what is on disk joins the exit notice
			for (const [stream, line] of Object.entries(job.flushPartials())) pushLine(line, stream as JobStream); // a last line without its newline (the writer is done)
			core.finalize(exitReason(code, signal));
		},
		end(reason) {
			core.dispose(reason);
		},
		exitKilled(reason) {
			if (core.closed) return;
			job.pollNow();
			core.finalize(reason);
		},
		dispose() {
			core.dispose("detached");
			job.kill();
		},
	};

	// The `close` event is always delivered on a later tick, so the exit of even the
	// fastest command reaches this subscription.
	unsubscribeExit = job.onExit((exit) => watch.exit(exit.code, exit.signal));
	unsubscribeLines = job.onLine(pushLine);
	stall?.start();
	core.armDeadline(options.timeoutMs, () => {
		job.pollNow(); // what is on disk joins the deadline notice; the job goes on writing
		core.finalize("deadline");
	});
	return watch;
}
