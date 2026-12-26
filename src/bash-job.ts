/**
 * A job started by `monitor` (Node only, no pi): the process side, kept for
 * the job's whole life whatever its watches do. It spawns through `./job.ts`,
 * reads the job's two log files from the first byte it writes (`./tail.ts`),
 * reports a spawn failure once, tells its listeners when the process exits —
 * with or without a watch — and offers the group kill `monitor_stop` uses.
 *
 * The job owns the reading of its own output: every complete line of either
 * log (raw — the `[stderr] ` tag of the notices is the watch's business) is
 * handed to the `onLine` subscribers, so what is job-level (the blocked flag)
 * is seen whether or not a watch is attached, and a watch is only a
 * subscription (`./bash-watch.ts`).
 */

import { startJob, killJobGroup, groupAlive, KILL_ESCALATE_MS, type Job, type LogOffsets } from "./job.ts";
import type { JobExit } from "./jobs.ts";
import { logDirectory, logPaths, type LogPaths } from "./paths.ts";
import { DEFAULT_POLL_MS, FileTailer } from "./tail.ts";

/** Either log file of a job. */
export type JobStream = "stdout" | "stderr";

export interface BashJobOptions {
	id: string;
	command: string;
	/** The shell that runs `command` (`<shell> -c <command>`); default `/bin/sh`. */
	shell?: string;
	/** Where the two log files go (default: `<agent dir>/pi-monitor`). */
	logDirectory?: string;
	/** Log polling interval (default `DEFAULT_POLL_MS`). */
	pollMs?: number;
	/** SIGKILL follows SIGTERM after this long (default `KILL_ESCALATE_MS`). */
	escalateMs?: number;
	/** A spawn failure, reported at most once (a synchronous one on the next tick, after the tool returned). */
	onError?: (message: string) => void;
}

export interface BashJob {
	/** 0 when the job could not be spawned. */
	readonly pid: number;
	/** The process group to signal; equals `pid` because the job is spawned detached. */
	readonly pgid: number;
	readonly logs: LogPaths;
	/** Where the job's output starts in the log files; undefined when nothing was spawned. */
	readonly offsets: LogOffsets | undefined;
	/** False once the process is gone — or when it never started. */
	readonly running: boolean;
	/** Observe the exit (code or signal); returns the unsubscribe function. Never called for a job that never started. */
	onExit(handler: (exit: JobExit) => void): () => void;
	/**
	 * Observe the output: every complete line the job writes to either log, as
	 * written (no tag), for the job's whole life — watched or not. Lines are
	 * read from a later tick than the spawn, so a subscriber attached right
	 * after `startBashJob` returns sees the job's first line. Returns the
	 * unsubscribe function.
	 */
	onLine(handler: (line: string, stream: JobStream) => void): () => void;
	/** Read what is on disk right now (used before a notice that must be complete). */
	pollNow(): void;
	/** The trailing line without its newline of each log, if any; only meaningful once the writer is done. */
	flushPartials(): Partial<Record<JobStream, string>>;
	/** SIGTERM the group, SIGKILL after the escalation. Idempotent; nothing to signal when the job never started. */
	kill(): void;
}

export function startBashJob(options: BashJobOptions): BashJob {
	const logs = logPaths(options.logDirectory ?? logDirectory(), options.id);
	const escalateMs = options.escalateMs ?? KILL_ESCALATE_MS;
	const exitHandlers = new Set<(exit: JobExit) => void>();
	const lineHandlers = new Set<(line: string, stream: JobStream) => void>();
	let running = true;
	let job: Job | undefined;
	let cancelEscalation: (() => void) | undefined;
	let tailOut: FileTailer | undefined;
	let tailErr: FileTailer | undefined;
	const tailers = (): FileTailer[] => (tailOut && tailErr ? [tailOut, tailErr] : []);
	const emit = (line: string, stream: JobStream): void => {
		for (const handler of lineHandlers) handler(line, stream);
	};

	const bashJob: BashJob = {
		get pid() {
			return job?.pid ?? 0;
		},
		get pgid() {
			return job?.pgid ?? 0;
		},
		logs,
		get offsets() {
			return job?.offsets;
		},
		get running() {
			return running;
		},
		onExit(handler) {
			exitHandlers.add(handler);
			return () => exitHandlers.delete(handler);
		},
		onLine(handler) {
			lineHandlers.add(handler);
			return () => lineHandlers.delete(handler);
		},
		pollNow() {
			for (const tailer of tailers()) tailer.poll();
		},
		flushPartials() {
			const out = tailOut?.flushPartial();
			const err = tailErr?.flushPartial();
			return { ...(out !== undefined ? { stdout: out } : {}), ...(err !== undefined ? { stderr: err } : {}) };
		},
		kill() {
			if (!job) return;
			cancelEscalation?.();
			cancelEscalation = killJobGroup(job.pgid, escalateMs);
		},
	};

	try {
		job = startJob(options.command, logs, { shell: options.shell });
	} catch (err) {
		// Reported like an asynchronous spawn error: after the tool has returned.
		running = false;
		const message = err instanceof Error ? err.message : String(err);
		process.nextTick(() => options.onError?.(message));
		return bashJob;
	}

	tailOut = new FileTailer(logs.stdout, (line) => emit(line, "stdout"), { startAt: job.offsets.stdout });
	tailErr = new FileTailer(logs.stderr, (line) => emit(line, "stderr"), { startAt: job.offsets.stderr });
	// A later tick, not now: whoever spawned the job subscribes to its lines synchronously
	// (the starting watch, the runtime's blocked flag) and must be in place before the first poll.
	setImmediate(() => {
		if (!running) return;
		for (const tailer of tailers()) tailer.start(options.pollMs ?? DEFAULT_POLL_MS);
	});

	job.child.once("error", (err) => {
		running = false;
		options.onError?.(err.message);
	});
	job.child.once("close", (code, signal) => {
		running = false;
		// The escalation timer only goes once the whole group is gone: a leader can
		// exit on SIGTERM while a grandchild that ignores it still needs the SIGKILL.
		if (!groupAlive(job!.pgid)) {
			cancelEscalation?.();
			cancelEscalation = undefined;
		}
		// Still polled by the exit handlers (`pollNow`): the exit notice must carry everything on disk.
		for (const handler of exitHandlers) handler({ code, signal });
		// The job is gone and reported: nothing left to read for it.
		for (const tailer of tailers()) tailer.stop();
	});
	return bashJob;
}
