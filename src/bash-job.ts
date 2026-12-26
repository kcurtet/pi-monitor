/**
 * A job started by `monitor` (Node only, no pi): the process side, kept for
 * the job's whole life whatever its watches do. It spawns through `./job.ts`,
 * reports a spawn failure once, tells its listeners when the process exits —
 * with or without a watch — and offers the group kill `monitor_stop` uses.
 */

import { startJob, killJobGroup, groupAlive, KILL_ESCALATE_MS, type Job, type LogOffsets } from "./job.ts";
import type { JobExit } from "./jobs.ts";
import { logDirectory, logPaths, type LogPaths } from "./paths.ts";

export interface BashJobOptions {
	id: string;
	command: string;
	/** The shell that runs `command` (`<shell> -c <command>`); default `/bin/sh`. */
	shell?: string;
	/** Where the two log files go (default: `<agent dir>/pi-monitor`). */
	logDirectory?: string;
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
	/** SIGTERM the group, SIGKILL after the escalation. Idempotent; nothing to signal when the job never started. */
	kill(): void;
}

export function startBashJob(options: BashJobOptions): BashJob {
	const logs = logPaths(options.logDirectory ?? logDirectory(), options.id);
	const escalateMs = options.escalateMs ?? KILL_ESCALATE_MS;
	const exitHandlers = new Set<(exit: JobExit) => void>();
	let running = true;
	let job: Job | undefined;
	let cancelEscalation: (() => void) | undefined;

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
		for (const handler of exitHandlers) handler({ code, signal });
	});
	return bashJob;
}
