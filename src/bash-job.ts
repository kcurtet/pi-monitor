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
 * subscription (`./bash-watch.ts`). `observeJob` gives a job started by
 * another runtime (an earlier pi session, another pi sharing the registry)
 * the same surface, so attach, stop and the TTL work on it unchanged.
 */

import { startJob, killJobGroup, groupAlive, KILL_ESCALATE_MS, type Job, type LogOffsets } from "./job.ts";
import type { JobExit } from "./jobs.ts";
import { logDirectory, logPaths, type LogPaths } from "./paths.ts";
import { DEFAULT_POLL_MS, FileTailer } from "./tail.ts";
import { statSync } from "node:fs";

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
	/**
	 * Stop observing — no more lines, no exit report, no polling — without
	 * touching the process (a session shutdown: the job outlives the
	 * runtime). Idempotent; `running` stays as it was.
	 */
	release(): void;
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
	let released = false;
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
		release() {
			released = true;
			for (const tailer of tailers()) tailer.stop();
			exitHandlers.clear();
			lineHandlers.clear();
			// The exit is the next session's reconcile to record; the `error` listener stays (an unlistened error
			// would be uncaught). The child handle is unref'd: a job meant to outlive pi must not keep pi's event
			// loop alive — a headless `pi -p` that started a persistent job otherwise never exits (seen in #8's smoke).
			job?.child.removeAllListeners("close");
			job?.child.unref();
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
		if (!running || released) return;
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

/** What `observeJob` needs: a job started by another runtime (an earlier pi session, or another pi sharing the registry). */
export interface ObserveJobOptions {
	id: string;
	pid: number;
	pgid: number;
	logs: LogPaths;
	/** Polling interval of the logs and of the liveness check (default `DEFAULT_POLL_MS`). */
	pollMs?: number;
	/** SIGKILL follows SIGTERM after this long (default `KILL_ESCALATE_MS`). */
	escalateMs?: number;
}

function sizeOf(path: string): number {
	try {
		return statSync(path).size;
	} catch {
		return 0;
	}
}

/**
 * A `BashJob` for a process this runtime did not start (its pid and group
 * live in the registry record): the same surface as `startBashJob`'s, so a
 * watch, a stop or the TTL work on it unchanged. It reads the logs from
 * their current end (nothing is replayed), polls the group's liveness on
 * the same interval, and reports the exit as unknown — the exit code of a
 * process that is not our child cannot be had. Liveness is the group's: a
 * leader that exited while a background child of `&` lives keeps the job
 * "running" until the whole group is gone.
 */
export function observeJob(options: ObserveJobOptions): BashJob {
	const { pid, pgid, logs } = options;
	const escalateMs = options.escalateMs ?? KILL_ESCALATE_MS;
	const exitHandlers = new Set<(exit: JobExit) => void>();
	const lineHandlers = new Set<(line: string, stream: JobStream) => void>();
	let running = pgid > 0 && groupAlive(pgid);
	let cancelEscalation: (() => void) | undefined;
	let timer: ReturnType<typeof setInterval> | undefined;
	const emit = (line: string, stream: JobStream): void => {
		for (const handler of lineHandlers) handler(line, stream);
	};
	const offsets = { stdout: sizeOf(logs.stdout), stderr: sizeOf(logs.stderr) };
	const tailOut = new FileTailer(logs.stdout, (line) => emit(line, "stdout"), { startAt: offsets.stdout });
	const tailErr = new FileTailer(logs.stderr, (line) => emit(line, "stderr"), { startAt: offsets.stderr });
	const check = (): void => {
		if (running && groupAlive(pgid)) return;
		if (!running) return;
		running = false;
		for (const tailer of [tailOut, tailErr]) tailer.poll(); // what is on disk joins the exit notice
		cancelEscalation?.();
		cancelEscalation = undefined;
		if (timer) clearInterval(timer);
		timer = undefined;
		for (const handler of exitHandlers) handler({ code: null, signal: null });
		for (const tailer of [tailOut, tailErr]) tailer.stop();
	};
	const bashJob: BashJob = {
		pid,
		pgid,
		logs,
		offsets,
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
			for (const tailer of [tailOut, tailErr]) tailer.poll();
		},
		flushPartials() {
			const out = tailOut.flushPartial();
			const err = tailErr.flushPartial();
			return { ...(out !== undefined ? { stdout: out } : {}), ...(err !== undefined ? { stderr: err } : {}) };
		},
		kill() {
			if (pgid <= 0) return;
			cancelEscalation?.();
			cancelEscalation = killJobGroup(pgid, escalateMs);
		},
		release() {
			running = false;
			if (timer) clearInterval(timer);
			timer = undefined;
			for (const tailer of [tailOut, tailErr]) tailer.stop();
			exitHandlers.clear();
			lineHandlers.clear();
		},
	};
	setImmediate(() => {
		if (!running) return;
		for (const tailer of [tailOut, tailErr]) tailer.start(options.pollMs ?? DEFAULT_POLL_MS);
		timer = setInterval(check, options.pollMs ?? DEFAULT_POLL_MS);
		timer.unref?.();
		check();
	});
	return bashJob;
}
