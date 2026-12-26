/**
 * A watch on a shell command (Node only, no pi): spawns the job as its own
 * process group with its output on disk (`./job.ts`), tails the two log files
 * (`./tail.ts`) into the watch core, and turns exit / deadline / stop into the
 * core's single final notice. The glue only supplies `deliver`.
 *
 * Notice lines: stdout lines as written; stderr lines prefixed `[stderr] `
 * (the tag is applied here, where the two files are merged into one stream).
 */

import { exitReason } from "./notice.ts";
import { startJob, killJobGroup, groupAlive, KILL_ESCALATE_MS, type Job } from "./job.ts";
import { logDirectory, logPaths, type LogPaths } from "./paths.ts";
import { DEFAULT_POLL_MS, FileTailer } from "./tail.ts";
import { WatchCore, type WatchCoreOptions } from "./watch-core.ts";

export const STDERR_TAG = "[stderr]";

export interface BashWatchOptions {
	id: string;
	description: string;
	command: string;
	/** Watch deadline in ms; 0 = none (persistent). Expiry kills the job (until ticket #4). */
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
}

export interface BashWatch {
	readonly core: WatchCore;
	/** 0 when the job could not be spawned. */
	readonly pid: number;
	readonly pgid: number;
	readonly logs: LogPaths;
	/** Kill the whole job group (SIGTERM, SIGKILL after the escalation). Idempotent. */
	stop(): void;
	/** Session shutdown: kill the group, end the watch without a notice. */
	dispose(): void;
}

export function createBashWatch(options: BashWatchOptions): BashWatch {
	const logs = logPaths(options.logDirectory ?? logDirectory(), options.id);
	// Created after the spawn, from the offsets measured before it (see startJob).
	let tailOut: FileTailer | undefined;
	let tailErr: FileTailer | undefined;
	const tailers = (): FileTailer[] => (tailOut && tailErr ? [tailOut, tailErr] : []);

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
		flushMs: options.flushMs,
		deliver: options.deliver,
		onEnded: (watch) => {
			for (const tailer of tailers()) tailer.stop();
			options.onEnded?.(watch);
		},
	});

	let job: Job | undefined;
	let cancelEscalation: (() => void) | undefined;

	const watch: BashWatch = {
		core,
		get pid() {
			return job?.pid ?? 0;
		},
		get pgid() {
			return job?.pgid ?? 0;
		},
		logs,
		stop() {
			if (!job) return;
			tailNow();
			flushPartials();
			cancelEscalation?.();
			cancelEscalation = killJobGroup(job.pgid, options.escalateMs ?? KILL_ESCALATE_MS);
		},
		dispose() {
			core.dispose();
			for (const tailer of tailers()) tailer.stop();
			if (!job) return;
			cancelEscalation?.();
			cancelEscalation = killJobGroup(job.pgid, options.escalateMs ?? KILL_ESCALATE_MS);
		},
	};

	try {
		job = startJob(options.command, logs, { shell: options.shell });
	} catch (err) {
		// Reported like an asynchronous spawn error: after the tool has returned.
		const message = err instanceof Error ? err.message : String(err);
		process.nextTick(() => {
			core.push(`[spawn error] ${message}`);
			core.finalize("error");
		});
		return watch;
	}

	tailOut = new FileTailer(logs.stdout, (line) => pushLine(line), { startAt: job.offsets.stdout });
	tailErr = new FileTailer(logs.stderr, (line) => pushLine(`${STDERR_TAG} ${line}`), { startAt: job.offsets.stderr });
	job.child.once("error", (err) => {
		core.push(`[spawn error] ${err.message}`);
		core.finalize("error");
	});
	job.child.once("close", (code, signal) => {
		if (!core.closed) {
			tailNow();
			flushPartials();
			core.finalize(exitReason(code, signal));
		}
		// The escalation timer only goes once the whole group is gone: a leader can
		// exit on SIGTERM while a grandchild that ignores it still needs the SIGKILL.
		if (!groupAlive(job!.pgid)) {
			cancelEscalation?.();
			cancelEscalation = undefined;
		}
	});
	for (const tailer of tailers()) tailer.start(options.pollMs ?? DEFAULT_POLL_MS);
	core.armDeadline(options.timeoutMs, () => {
		watch.stop();
		core.finalize("timeout");
	});
	return watch;
}
