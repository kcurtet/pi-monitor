/**
 * The text `/monitors` and `monitor_list` show (pure): the session's jobs —
 * running first, each with the status of its watch — plus the WebSocket
 * watches, which have no job. The `WatchRegistry` map is what the runtime
 * keeps its attached watches in.
 */

import { questionText } from "./blocked.ts";
import type { JobExit, JobKillReason, JobOwner, JobRecord, JobState, WatchStatus } from "./jobs.ts";
import { MONITORS_TAIL_LINES } from "./notice.ts";
import type { LogPaths } from "./paths.ts";
import { cwdSuffix, abbreviateHome } from "./paths.ts";
import type { WatchCore } from "./watch-core.ts";

export const NO_MONITORS_TEXT = "No running monitors.";

/** A record with a `core` (the runtime adds its bash/ws handles next to it). */
export interface WatchLike {
	core: WatchCore;
}

export class WatchRegistry<W extends WatchLike> {
	private readonly watches = new Map<string, W>();

	add(watch: W): void {
		this.watches.set(watch.core.id, watch);
	}

	get(id: string): W | undefined {
		return this.watches.get(id);
	}

	remove(id: string): void {
		this.watches.delete(id);
	}

	list(): W[] {
		return [...this.watches.values()];
	}

	get size(): number {
		return this.watches.size;
	}

	clear(): void {
		this.watches.clear();
	}
}

const seconds = (ms: number) => Math.max(0, Math.round(ms / 1000));

/** What the state text of a job needs. */
export interface JobStateView {
	state: JobState;
	exit: JobExit | undefined;
	startedAt: number;
	endedAt: number | undefined;
	/** Why a killed job was killed (`stopped` / `ttl`); absent = plain `killed`. */
	killReason?: JobKillReason;
}

/** `running 12s` · `exit 0 after 3s` · `exit unknown after 3s` · `signal SIGKILL after 9s` · `killed(stopped) after 10s` · `killed(ttl) after 10s`. */
export function formatJobState(job: JobStateView, now = Date.now()): string {
	if (job.state === "running") return `running ${seconds(now - job.startedAt)}s`;
	const after = `after ${seconds((job.endedAt ?? now) - job.startedAt)}s`;
	if (job.state === "killed") return `killed${job.killReason ? `(${job.killReason})` : ""} ${after}`;
	if (job.exit?.signal) return `signal ${job.exit.signal} ${after}`;
	return `exit ${job.exit?.code ?? "unknown"} ${after}`;
}

/** `attached` · `ended(deadline)`. */
export function formatWatchStatus(watch: WatchStatus): string {
	return watch.status === "attached" ? "attached" : `ended(${watch.reason})`;
}

/** Whether the job's active watch reports it stalled (policy `stallMs`): the flag is the watch's, so the text takes it from the runtime. */
export type StallView = (job: JobRecord) => boolean;
const neverStalled: StallView = () => false;

/** The owner of a job as a listing names it (NUT-186): the herdr pane the session runs in when it is known, else its pi session id. */
export function ownerLabel(owner: JobOwner): string {
	return owner.paneId !== undefined ? `pane ${owner.paneId}` : `session ${owner.sessionId}`;
}

/**
 * The suffix that names the owner of a job that is not `sessionId`'s:
 * ` · [pane w1:p2]` / ` · [session <id>]` — the shape of the cwd suffix
 * (`./paths.ts`). Nothing for the session's own job, for a record without an
 * owner (from before NUT-186), or when no session id is given (a runtime that
 * knows no session: the lines stay as they were).
 */
export function ownerSuffix(owner: JobOwner | undefined, sessionId: string | undefined, separator = " · "): string {
	if (!owner || sessionId === undefined || owner.sessionId === sessionId) return "";
	return `${separator}[${ownerLabel(owner)}]`;
}

/** One job line for `monitor_list` and `/monitors`; a blocked job says so with its question, a stalled one (per `stalled`) says so; a job whose cwd is not `sessionCwd` ends with ` · [dir]` (`./paths.ts`), and a job another session started with ` · [owner]` after it. */
export function formatJobLine(job: JobRecord, now = Date.now(), stalled = false, sessionCwd?: string, sessionId?: string): string {
	const blocked = job.blocked.blocked ? `, blocked: ${questionText(job.blocked.question)}` : "";
	const stall = stalled ? ", stalled" : "";
	return `- ${job.id} [bash] ${job.description} — ${formatJobState(job, now)}${blocked}${stall}, watch ${formatWatchStatus(job.watch)}${cwdSuffix(job.cwd, sessionCwd)}${ownerSuffix(job.owner, sessionId)}`;
}

/**
 * One job line for `/monitors` (the user's command): the `monitor_list` line
 * plus what the list leaves out — the events the job's watches delivered
 * (they outlive the watches) and the two log files — with the cwd suffix
 * (`sessionCwd` given) last, after the log paths, and the owner suffix
 * (`sessionId` given) after it.
 */
export function formatJobMonitorsLine(job: JobRecord, eventsDelivered: number, now = Date.now(), stalled = false, sessionCwd?: string, sessionId?: string): string {
	return `${formatJobLine(job, now, stalled)} · ${eventsDelivered} events · ${job.logs.stdout} · ${job.logs.stderr}${cwdSuffix(job.cwd, sessionCwd)}${ownerSuffix(job.owner, sessionId)}`;
}

/** What `/monitors <id>` needs of a job. */
export interface JobTailView extends JobStateView {
	id: string;
	description: string;
	logs: LogPaths;
	/** Where the job runs; a record without it (not produced by this format) reads `unknown`. */
	cwd?: string;
}

/**
 * `/monitors <id>`: the job, its state, where it runs (`cwd:`, always — the
 * session's own jobs too), then the last lines of its stdout log and — only
 * when it has output — of its stderr log, tagged `[stderr]`. The two logs
 * are separate files, so they cannot be interleaved: stdout first, stderr
 * below, each under its path.
 */
export function formatJobTail(job: JobTailView, tails: { stdout: string[]; stderr: string[] }, now = Date.now(), max = MONITORS_TAIL_LINES): string {
	const header = `${job.id} (${job.description}) — ${formatJobState(job, now)} · last ${max} lines\ncwd: ${job.cwd ? abbreviateHome(job.cwd) : "unknown"}`;
	if (tails.stdout.length === 0 && tails.stderr.length === 0) return `${header}\n(no output yet)`;
	const body = (lines: string[]) => (lines.length === 0 ? "(no output)" : lines.join("\n"));
	const out = [header, `Last lines of ${job.logs.stdout}:`, body(tails.stdout)];
	if (tails.stderr.length > 0) out.push(`Last lines of ${job.logs.stderr} (tagged [stderr]):`, body(tails.stderr.map((line) => `[stderr] ${line}`)));
	return out.join("\n");
}

/** One ws watch line (no job behind it: events and runtime, as in v0.1). */
export function formatWsLine(watch: WatchCore, now = Date.now()): string {
	return formatMonitorsLine(watch, now);
}

/** One line per watch core for `/monitors` (v0.1 form, kept for ws watches). */
export function formatMonitorsLine(watch: WatchCore, now = Date.now()): string {
	return `${watch.id} [${watch.kind}] ${watch.description} — ${watch.events.eventCount} events, ${Math.round((now - watch.startedAt) / 1000)}s`;
}

/** The `monitor_list` text: the bullet list (each job of another directory than `sessionCwd` ending with its cwd suffix, each job of another session than `sessionId` with its owner suffix), or the no-monitors message. */
export function formatMonitorList(jobs: JobRecord[], wsWatches: WatchCore[], now = Date.now(), isStalled: StallView = neverStalled, sessionCwd?: string, sessionId?: string): string {
	if (jobs.length === 0 && wsWatches.length === 0) return NO_MONITORS_TEXT;
	return [...jobs.map((job) => formatJobLine(job, now, isStalled(job), sessionCwd, sessionId)), ...wsWatches.map((w) => formatWsLine(w, now))].join("\n");
}

/** The `details` payload of `monitor_list`; `stalled` per job comes from `isStalled` (the active watch's flag), `owner` is the session that started the job (absent on a record without one). */
export function monitorListDetails(jobs: JobRecord[], wsWatches: WatchCore[], now = Date.now(), isStalled: StallView = neverStalled) {
	return {
		jobs: jobs.map((job) => ({
			taskId: job.id,
			description: job.description,
			kind: "bash",
			state: job.state,
			pid: job.pid,
			pgid: job.pgid,
			exit: job.exit ?? null,
			...(job.killReason ? { killReason: job.killReason } : {}),
			...(job.owner ? { owner: job.owner } : {}),
			secondsRunning: job.state === "running" ? seconds(now - job.startedAt) : seconds((job.endedAt ?? now) - job.startedAt),
			watch: formatWatchStatus(job.watch),
			blocked: job.blocked.blocked,
			...(job.blocked.blocked ? { question: job.blocked.question ?? "" } : {}),
			stalled: isStalled(job),
			logs: job.logs,
		})),
		watches: wsWatches.map((w) => ({
			taskId: w.id,
			description: w.description,
			kind: "ws",
			secondsRunning: seconds(now - w.startedAt),
			events: w.events.eventCount,
		})),
	};
}
