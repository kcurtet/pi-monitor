/**
 * Job process management (Node only, no pi): spawn a command as the leader of
 * its own process group with its output on disk, and signal the whole group.
 *
 * `detached: true` makes libuv call `setsid()` in the child before `exec`, so
 * the shell is a session and group leader: its pgid equals its pid and every
 * descendant it spawns inherits that pgid. `process.kill(-pgid, sig)` then
 * reaches the whole tree (the same technique as pi's bash tool).
 */

import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, fstatSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";

import type { LogPaths } from "./paths.ts";

/** SIGKILL follows SIGTERM after this long (spec R2). */
export const KILL_ESCALATE_MS = 5_000;

/** Where each log file ended before the job was spawned: tailing starts here. */
export interface LogOffsets {
	stdout: number;
	stderr: number;
}

/** How `startJob` runs the command. */
export interface JobOptions {
	/** The shell that runs `command` as `<shell> -c <command>`; default `/bin/sh` (`shell: true`). */
	shell?: string;
}

export interface Job {
	/** 0 when the job could not be spawned — its `child` then says why. */
	pid: number;
	/** The process group to signal; equals `pid` because the job is spawned detached. */
	pgid: number;
	/**
	 * Emits `error` on the next tick when the spawn failed after the call (ENOENT,
	 * EACCES, EAGAIN, EMFILE, ENFILE of the shell — libuv reports these only once
	 * it tried to exec); `pid` is then 0. Listen for it: an unlistened `error`
	 * event is an uncaught exception that takes the whole session down.
	 */
	child: ChildProcess;
	logs: LogPaths;
	offsets: LogOffsets;
}

/**
 * Runs `command` through the shell (`$SHELL -c` semantics of `shell: true`),
 * stdin closed, stdout and stderr appended to two log files created on demand.
 * The parent's copies of the file descriptors are closed right after the spawn;
 * the child keeps its own. `offsets` tells a tailer where the job's output starts
 * when the files already held earlier content (ids are reused across sessions).
 */
export function startJob(command: string, logs: LogPaths, options: JobOptions = {}): Job {
	mkdirSync(dirname(logs.stdout), { recursive: true });
	const outFd = openSync(logs.stdout, "a");
	const errFd = openSync(logs.stderr, "a");
	// Measured before the spawn, so nothing the job writes can slip in before it.
	const offsets = { stdout: fstatSync(outFd).size, stderr: fstatSync(errFd).size };
	try {
		const child = spawn(command, {
			shell: options.shell ?? true,
			detached: process.platform !== "win32",
			stdio: ["ignore", outFd, errFd],
		});
		// A failed exec is not an exception here: no pid, and `error` on the next tick.
		// Dropping the child would turn that into an uncaught exception; it is kept,
		// unstarted (pid 0), for the caller's `error` listener to report.
		const pid = child.pid ?? 0;
		return { pid, pgid: pid, child, logs, offsets };
	} finally {
		closeSync(outFd);
		closeSync(errFd);
	}
}

/** `process.kill`, or a test double that records instead of signalling. */
export type Kill = (pid: number, signal: NodeJS.Signals | 0) => unknown;

/**
 * True when at least one process of the group still exists. A job that never
 * started (pgid 0) has none — and `kill(0, …)` would mean *our own* group.
 */
export function groupAlive(pgid: number, kill: Kill = process.kill): boolean {
	if (pgid <= 0) return false;
	try {
		kill(-pgid, 0);
		return true;
	} catch {
		return false;
	}
}

/**
 * Sends `signal` to the whole group. Returns false when nothing was signalled
 * (already gone, or not a group: pgid 0 would be every process in ours).
 *
 * The bare pid is tried only when the group signal fails with EPERM. On ESRCH
 * the group is empty, and the leader belongs to it, so the leader is gone too:
 * signalling its pid then could only reach an unrelated process that has
 * reused it — and the SIGKILL escalation repeats the attempt 5 s later.
 */
export function signalGroup(pgid: number, signal: NodeJS.Signals, kill: Kill = process.kill): boolean {
	if (pgid <= 0) return false;
	try {
		kill(-pgid, signal);
		return true;
	} catch (err) {
		if (errnoCode(err) !== "EPERM") return false;
	}
	try {
		kill(pgid, signal);
		return true;
	} catch {
		return false;
	}
}

function errnoCode(err: unknown): string | undefined {
	return (err as NodeJS.ErrnoException | undefined)?.code;
}

/**
 * SIGTERM the group, then SIGKILL whatever is left after `escalateMs`.
 * Returns a function that cancels the escalation (call it only once the group
 * is known to be gone).
 */
export function killJobGroup(pgid: number, escalateMs = KILL_ESCALATE_MS, kill: Kill = process.kill): () => void {
	if (pgid <= 0) return () => {}; // nothing was started: nothing to signal, no timer
	signalGroup(pgid, "SIGTERM", kill);
	const timer = setTimeout(() => signalGroup(pgid, "SIGKILL", kill), escalateMs);
	timer.unref?.();
	return () => clearTimeout(timer);
}
