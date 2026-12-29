/**
 * The jobs of one runtime (pure bookkeeping: a map of records — no processes,
 * no timers, no delivery). A **job** is the process `monitor` started; a
 * **watch** is a subscription to its output that ends at its deadline while
 * the job goes on. The runtime records a job's exit here even when nobody is
 * watching, and only `monitor_stop` marks a job `killed`. A job's blocked
 * flag (`./blocked.ts`) lives on its record: it is the job's state, scanned
 * whether or not a watch is attached, and goes down when the job ends. The
 * stalled flag is **not** here: it is a watch's (a policy, `./stall-timer.ts`).
 *
 * Durable records (spec R3): every record carries its TTL and the time of
 * its last change (`updatedAt`) — the registry file (`./registry-file.ts`)
 * merges record by record on that stamp, so two sessions sharing the file
 * never lose each other's jobs.
 */

import { notBlocked, type BlockedFlag } from "./blocked.ts";
import type { LogPaths } from "./paths.ts";
import type { WatchPolicy } from "./policy.ts";

export type JobState = "running" | "exited" | "killed";

export type JobKillReason = "stopped" | "ttl";

/** The exit of a job that was not watched to its end (its process was gone at a session start): code and signal unknown. */
export const UNKNOWN_EXIT: JobExit = Object.freeze({ code: null, signal: null });

/** How a process ended: its exit code, or the signal that killed it. */
export interface JobExit {
	code: number | null;
	signal: string | null;
}

/**
 * Who started a job (NUT-186): the pi session (`ctx.sessionManager.getSessionId()`)
 * — the key: only that session is told about the job at a session start.
 * `paneId` is the herdr pane the session ran in (`HERDR_PANE_ID`), a label for
 * the listings: a pane id is reused after a herdr restart, so it is never a key.
 */
export interface JobOwner {
	sessionId: string;
	paneId?: string;
}

/** The watch on a job: attached, or ended (deadline / exit / stopped / detached). */
export type WatchStatus = { status: "attached" } | { status: "ended"; reason: string };

export interface JobRecord {
	id: string;
	description: string;
	command: string;
	cwd: string;
	/** 0 for a job that could not be spawned (such jobs are not registered). */
	pid: number;
	pgid: number;
	startedAt: number;
	state: JobState;
	exit: JobExit | undefined;
	endedAt: number | undefined;
	logs: LogPaths;
	/** The last watch policy used on the job: what `monitor_attach` restores. */
	policy: WatchPolicy;
	/** The job's TTL from its start: at `startedAt + ttlMs` the job is killed (spec R3, D1). Absent on an older record = the default. */
	ttlMs?: number;
	/** Why a `killed` job was killed: `monitor_stop` (`stopped`) or its TTL (`ttl`). */
	killReason?: JobKillReason;
	/** When the record last changed (ms): the registry file's merge key — the higher wins. */
	updatedAt?: number;
	/** Raised by a `::monitor-blocked::` line, lowered by any later one; never up once the job ended. */
	blocked: BlockedFlag;
	watch: WatchStatus;
	/** The pi session that started the job; absent on a record from before NUT-186 (listed, never announced). */
	owner?: JobOwner;
}

/** The reason a watch ended, as the job record keeps it (`exited …` notices → `exit`). */
export function watchEndReason(reason: string): string {
	return reason.startsWith("exited") ? "exit" : reason;
}

export class JobRegistry {
	private readonly jobs = new Map<string, JobRecord>();

	add(job: JobRecord): void {
		if (job.updatedAt === undefined) job.updatedAt = Date.now();
		this.jobs.set(job.id, job);
	}

	get(id: string): JobRecord | undefined {
		return this.jobs.get(id);
	}

	has(id: string): boolean {
		return this.jobs.has(id);
	}

	remove(id: string): void {
		this.jobs.delete(id);
	}

	/** Replaces every record (the registry file was reloaded and merged): the records are plain data, the process handles are the runtime's. */
	replaceAll(jobs: readonly JobRecord[]): void {
		this.jobs.clear();
		for (const job of jobs) this.jobs.set(job.id, job);
	}

	/** Running jobs first, then the ended ones; each group in start order. */
	list(): JobRecord[] {
		const all = [...this.jobs.values()];
		const ended = all.filter((job) => job.state !== "running");
		if (ended.length === 0) return all;
		return [...all.filter((job) => job.state === "running"), ...ended];
	}

	running(): JobRecord[] {
		return this.list().filter((job) => job.state === "running");
	}

	get size(): number {
		return this.jobs.size;
	}

	/**
	 * The process is gone. Recorded whatever the watch did (there may be none).
	 * A job `monitor_stop` killed stays `killed`; only how the kill landed is kept.
	 */
	recordExit(id: string, exit: JobExit, at: number = Date.now()): void {
		const job = this.jobs.get(id);
		if (!job || job.state === "exited") return;
		job.exit = exit;
		job.updatedAt = at;
		job.blocked = notBlocked(); // nobody can answer a process that is gone
		if (job.state === "killed") return;
		job.state = "exited";
		job.endedAt = at;
		job.updatedAt = at;
	}

	/** `monitor_stop` or the TTL signalled the group: the job is over, whatever it does with the signal. */
	recordKilled(id: string, at: number = Date.now(), reason: JobKillReason = "stopped"): void {
		const job = this.jobs.get(id);
		if (!job || job.state !== "running") return;
		job.state = "killed";
		job.killReason = reason;
		job.endedAt = at;
		job.updatedAt = at;
		job.blocked = notBlocked();
	}

	/** The record changed outside the mutators (the blocked flag): stamps it, so the registry file's merge can tell. */
	touch(id: string, at: number = Date.now()): void {
		const job = this.jobs.get(id);
		if (job) job.updatedAt = at;
	}

	setPolicy(id: string, policy: WatchPolicy, at: number = Date.now()): void {
		const job = this.jobs.get(id);
		if (job) {
			job.policy = policy;
			job.updatedAt = at;
		}
	}

	watchAttached(id: string, at: number = Date.now()): void {
		const job = this.jobs.get(id);
		if (job) {
			job.watch = { status: "attached" };
			job.updatedAt = at;
		}
	}

	watchEnded(id: string, reason: string, at: number = Date.now()): void {
		const job = this.jobs.get(id);
		if (job) {
			job.watch = { status: "ended", reason };
			job.updatedAt = at;
		}
	}

	clear(): void {
		this.jobs.clear();
	}
}
