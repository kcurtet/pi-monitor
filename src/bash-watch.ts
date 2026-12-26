/**
 * A watch on a bash job (Node only, no pi): two tailers (`./tail.ts`) feed the
 * job's log files into the watch core, which turns exit / deadline / stop into
 * the core's single final notice. The glue only supplies `deliver`.
 *
 * A watch is a subscription to a job (`./bash-job.ts`), not the job's owner:
 * `createBashWatch` starts a job and watches it (what `monitor` does);
 * `watchBashJob` watches a job that already runs, from the current end of its
 * logs (what `monitor_attach` does). Both end at the deadline and leave the
 * job running; only `BashJob.kill()` ends the job.
 *
 * Notice lines: stdout lines as written; stderr lines prefixed `[stderr] `
 * (the tag is applied here, where the two files are merged into one stream).
 */

import { startBashJob, type BashJob } from "./bash-job.ts";
import type { LogOffsets } from "./job.ts";
import { exitReason } from "./notice.ts";
import type { LogPaths } from "./paths.ts";
import { DEFAULT_POLL_MS, FileTailer } from "./tail.ts";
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
	/** Log polling interval (default `DEFAULT_POLL_MS`). */
	pollMs?: number;
	/** Events batching interval (default `FLUSH_INTERVAL_MS`). */
	flushMs?: number;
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
	pollMs?: number;
	flushMs?: number;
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
	/** The job exited: deliver what is on disk, then the one exit notice. */
	exit(code: number | null, signal: string | null): void;
	/** End the watch without any notice (monitor_stop); the reason is kept for `onEnded`. */
	end(reason: string): void;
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
		pollMs: options.pollMs,
		flushMs: options.flushMs,
		deliver: options.deliver,
		onEnded: options.onEnded,
		from: job.offsets,
	});
	if (job.pgid > 0) job.onExit((exit) => options.onExit?.(exit));
	return watch;
}

/**
 * `monitor_attach`: a new watch on a running job. It starts at the current end
 * of the log files — nothing is replayed — and ends with the job's exit notice
 * or at the deadline. `from` is for the starting watch (the pre-spawn offsets).
 */
export function watchBashJob(options: BashWatchAttachOptions & { from?: LogOffsets }): BashWatch {
	const { job } = options;
	const logs = job.logs;
	let tailOut: FileTailer | undefined;
	let tailErr: FileTailer | undefined;
	const tailers = (): FileTailer[] => (tailOut && tailErr ? [tailOut, tailErr] : []);
	let unsubscribe: (() => void) | undefined;

	function pushLine(line: string): void {
		if (line.trim()) core.push(line);
	}

	/** Read what is on disk right now (used before a notice that must be complete). */
	function tailNow(): void {
		for (const tailer of tailers()) tailer.poll();
	}

	/** A last line without its newline (the writer is done) becomes an event too. */
	function flushPartials(): void {
		const out = tailOut?.flushPartial();
		if (out !== undefined) pushLine(out);
		const err = tailErr?.flushPartial();
		if (err !== undefined) pushLine(`${STDERR_TAG} ${err}`);
	}

	const core = new WatchCore({
		id: options.id,
		description: options.description,
		kind: "bash",
		logs,
		pid: job.pid,
		flushMs: options.flushMs,
		deliver: options.deliver,
		onEnded: (watch) => {
			unsubscribe?.();
			for (const tailer of tailers()) tailer.stop();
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
		exit(code, signal) {
			if (core.closed) return;
			tailNow();
			flushPartials();
			core.finalize(exitReason(code, signal));
		},
		end(reason) {
			core.dispose(reason);
		},
		dispose() {
			core.dispose("detached");
			job.kill();
		},
	};

	// The `close` event is always delivered on a later tick, so the exit of even the
	// fastest command reaches this subscription.
	unsubscribe = job.onExit((exit) => watch.exit(exit.code, exit.signal));
	const from = options.from;
	tailOut = new FileTailer(logs.stdout, (line) => pushLine(line), from ? { startAt: from.stdout } : {});
	tailErr = new FileTailer(logs.stderr, (line) => pushLine(`${STDERR_TAG} ${line}`), from ? { startAt: from.stderr } : {});
	for (const tailer of tailers()) tailer.start(options.pollMs ?? DEFAULT_POLL_MS);
	core.armDeadline(options.timeoutMs, () => {
		tailNow(); // what is on disk joins the deadline notice; the job goes on writing
		core.finalize("deadline");
	});
	return watch;
}
