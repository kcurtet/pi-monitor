/**
 * The jobs of one runtime (pure bookkeeping: a map of records — no processes,
 * no timers, no delivery). A **job** is the process `monitor` started; a
 * **watch** is a subscription to its output that ends at its deadline while
 * the job goes on. The runtime records a job's exit here even when nobody is
 * watching, and only `monitor_stop` marks a job `killed`. A job's blocked
 * flag (`./blocked.ts`) lives on its record: it is the job's state, scanned
 * whether or not a watch is attached, and goes down when the job ends.
 */

import { notBlocked, type BlockedFlag } from "./blocked.ts";
import type { LogPaths } from "./paths.ts";
import { clearStall } from "./stall.ts";
import type { WatchPolicy } from "./policy.ts";

export type JobState = "running" | "exited" | "killed";

/** How a process ended: its exit code, or the signal that killed it. */
export interface JobExit {
	code: number | null;
	signal: string | null;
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
	/** Raised by a `::monitor-blocked::` line, lowered by any later one; never up once the job ended. */
	blocked: BlockedFlag;
	/** Raised by a watch with `stallMs` after that much silence (`./stall.ts`), lowered by any later line; never up once the job ended. */
	stalled: boolean;
	watch: WatchStatus;
}

/** Raises the job's stalled flag; see `./stall.ts`. */
export { raiseStall } from "./stall.ts";

/** The reason a watch ended, as the job record keeps it (`exited …` notices → `exit`). */
export function watchEndReason(reason: string): string {
	return reason.startsWith("exited") ? "exit" : reason;
}

export class JobRegistry {
	private readonly jobs = new Map<string, JobRecord>();

	add(job: JobRecord): void {
		this.jobs.set(job.id, job);
	}

	get(id: string): JobRecord | undefined {
		return this.jobs.get(id);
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
		job.blocked = notBlocked(); // nobody can answer a process that is gone
		clearStall(job); // and a process that is gone is not silent, it is over
		if (job.state === "killed") return;
		job.state = "exited";
		job.endedAt = at;
	}

	/** `monitor_stop` signalled the group: the job is over, whatever it does with the signal. */
	recordKilled(id: string, at: number = Date.now()): void {
		const job = this.jobs.get(id);
		if (!job || job.state !== "running") return;
		job.state = "killed";
		job.endedAt = at;
		job.blocked = notBlocked();
		clearStall(job);
	}

	setPolicy(id: string, policy: WatchPolicy): void {
		const job = this.jobs.get(id);
		if (job) job.policy = policy;
	}

	watchAttached(id: string): void {
		const job = this.jobs.get(id);
		if (job) job.watch = { status: "attached" };
	}

	watchEnded(id: string, reason: string): void {
		const job = this.jobs.get(id);
		if (job) job.watch = { status: "ended", reason };
	}

	clear(): void {
		this.jobs.clear();
	}
}
