/**
 * The session's jobs and watches (Node only, no pi): the operations behind the
 * tools. `monitor` starts a job plus its watch (or a WebSocket watch);
 * `monitor_attach` adds a watch to a running job; `monitor_stop` kills jobs
 * and ends watches silently; `monitor_list` reports. The pure modules keep the
 * records (`./jobs.ts`) and build the text (`./registry.ts`, `./results.ts`,
 * `./notice.ts`); this module wires processes (`./bash-job.ts`,
 * `./bash-watch.ts`) and only gets `deliver` injected by the glue.
 */

import { type BashJob, type JobStream } from "./bash-job.ts";
import { createBashWatch, STDERR_TAG, watchBashJob, type BashWatch } from "./bash-watch.ts";
import { feedLine, notBlocked } from "./blocked.ts";
import { formatFooter, type FooterJob } from "./footer.ts";
import { JobRegistry, watchEndReason, type JobExit, type JobRecord, type JobState } from "./jobs.ts";
import { formatJobEnded, lastLines, tailLines } from "./notice.ts";
import type { LogPaths } from "./paths.ts";
import { isEventLine, resolveWatchPolicy, type PolicyDefaults, type WatchPolicy, type WatchPolicyParams } from "./policy.ts";
import { formatJobState, formatJobMonitorsLine, formatJobTail, formatMonitorList, formatWsLine, monitorListDetails, WatchRegistry } from "./registry.ts";
import { formatAttachResult, formatStarted, formatStopped } from "./results.ts";
import { readLastLines } from "./tail.ts";
import { createTaskIdAssigner } from "./task-id.ts";
import { WatchCore, type WatchCoreOptions } from "./watch-core.ts";

export interface MonitorRuntimeOptions {
	/** Formats and sends a notice (the glue: `pi.sendMessage`). */
	deliver: WatchCoreOptions["deliver"];
	/** Id assigner (`mon-N`); default: one counter per runtime. */
	nextId?: () => string;
	logDirectory?: string;
	cwd?: string;
	now?: () => number;
	pollMs?: number;
	/** Events debounce (default 2 s). */
	flushMs?: number;
	/** Max-wait of the debounce (default 30 s). */
	maxWaitMs?: number;
	escalateMs?: number;
	/** Test seam over the policy's default deadline (10 min); the maximum stays the 24 h constant. */
	defaultTimeoutMs?: number;
	/** Called whenever a job is added (its record exists by then) — the footer starts watching from there. */
	onJobsChanged?: () => void;
}

export interface MonitorStartParams extends WatchPolicyParams {
	command?: string;
	ws?: string;
	description: string;
}

export interface MonitorAttachParams extends WatchPolicyParams {
	taskId: string;
}

export interface MonitorStopParams {
	taskId: string;
}

/** What every tool answers: the text the model reads plus a structured payload. */
export interface OpResult<T = Record<string, unknown>> {
	text: string;
	details: T;
}

interface Watch {
	core: WatchCore;
	bash?: BashWatch;
	ws?: WebSocket;
}

export class MonitorRuntime {
	readonly jobs = new JobRegistry();
	readonly watches = new WatchRegistry<Watch>();
	/** The process handle of every job started in this runtime, watched or not. */
	private readonly handles = new Map<string, BashJob>();
	/** Events already delivered by the watches that ended on a job (the attached watch's are still on its core). */
	private readonly delivered = new Map<string, number>();
	private readonly options: MonitorRuntimeOptions;
	private readonly nextId: () => string;
	private readonly policy: PolicyDefaults;

	constructor(options: MonitorRuntimeOptions) {
		this.options = options;
		this.nextId = options.nextId ?? createTaskIdAssigner();
		this.policy = { defaultMs: options.defaultTimeoutMs };
	}

	private get now(): number {
		return (this.options.now ?? Date.now)();
	}

	/** `monitor`: start a job (or a ws watch) and its watch. */
	start(params: MonitorStartParams): OpResult<{ taskId: string; kind: WatchCore["kind"]; source: "command" | "websocket"; timeoutMs: number; persistent: boolean; description: string; untilExit: boolean; stallMs?: number; notifyOn?: string; logs?: LogPaths }> {
		const hasCmd = params.command !== undefined;
		const hasWs = params.ws !== undefined;
		if (hasCmd === hasWs) throw new Error("Provide exactly one of `command` or `ws`.");
		if (params.ws !== undefined && !/^wss?:\/\//i.test(params.ws)) throw new Error("`ws` must be a ws:// or wss:// URL.");
		const resolved = resolveWatchPolicy(params, this.policy);
		// stallMs promises a stalled notice about a job; a ws watch has no job and ignores it — its effective policy drops it, and the text and details follow.
		const policy = params.command !== undefined ? resolved : { ...resolved, stallMs: 0 };
		const id = this.nextId();
		const watch = params.command !== undefined ? this.startBash(id, params.command, params.description, policy) : this.startWs(id, params.ws!, params.description, policy);
		const logs = watch.bash?.logs;
		if (this.jobs.get(id)) this.options.onJobsChanged?.();
		return {
			text: formatStarted({ id, description: params.description, kind: params.command !== undefined ? "command" : "websocket", policy, logs }),
			details: {
				taskId: id,
				kind: watch.core.kind,
				source: params.command !== undefined ? "command" : "websocket",
				timeoutMs: policy.timeoutMs,
				persistent: policy.persistent,
				description: params.description,
				untilExit: policy.untilExit,
				...(watch.bash ? { stallMs: policy.stallMs } : {}),
				...(policy.notifyOn ? { notifyOn: policy.notifyOn.source } : {}),
				...(logs ? { logs } : {}),
			},
		};
	}

	/**
	 * `monitor_attach`: a new watch on a job of this runtime. An unknown id, an
	 * active watch (one per job) and an ended job (its exit and last lines
	 * instead) are answers, not throws.
	 */
	attach(params: MonitorAttachParams): OpResult<{ taskId: string; attached: boolean; blocked: boolean; stalled: boolean; question?: string; policyRestored?: boolean; timeoutMs?: number; persistent?: boolean; untilExit?: boolean; stallMs?: number; notifyOn?: string; state?: JobState; exit?: JobExit | null }> {
		const { taskId } = params;
		const job = this.jobs.get(taskId);
		const handle = this.handles.get(taskId);
		if (!job || !handle) {
			return { text: `No job with taskId ${taskId}. monitor_attach works on jobs started with monitor in this session (WebSocket watches have no job); use monitor_list to see them.`, details: { taskId, attached: false, blocked: false, stalled: false } };
		}
		if (job.state !== "running") {
			const tails = { stdout: lastLines(readLastLines(job.logs.stdout)), stderr: lastLines(readLastLines(job.logs.stderr)) };
			return { text: formatJobEnded(job, tails, this.now), details: { taskId, attached: false, blocked: false, stalled: false, state: job.state, exit: job.exit ?? null } };
		}
		if (this.watches.get(taskId)) {
			return { text: `${taskId} (${job.description}) already has an active watch — one watch per job. Its notices keep arriving; monitor_stop it first if you want a watch with another policy.`, details: { taskId, attached: false, blocked: job.blocked.blocked, stalled: this.isStalled(job) } };
		}
		const restore = !hasPolicyParams(params);
		const policy = restore ? job.policy : resolveWatchPolicy(params, this.policy); // an invalid notifyOn throws here, before the watch exists
		this.jobs.setPolicy(taskId, policy);
		const watch = watchBashJob({
			job: handle,
			id: taskId,
			description: job.description,
			timeoutMs: policy.timeoutMs,
			flushMs: this.options.flushMs,
			maxWaitMs: this.options.maxWaitMs,
			quiet: policy,
			onStall: (silentMs) => this.onJobStall(taskId, silentMs),
			deliver: this.options.deliver,
			onEnded: (core) => this.onEnded(core),
		});
		this.watches.add({ core: watch.core, bash: watch });
		this.jobs.watchAttached(taskId);
		const blocked = job.blocked.blocked ? job.blocked.question : undefined;
		return {
			text: formatAttachResult({ id: taskId, description: job.description, policy, runningMs: this.now - job.startedAt, blocked }),
			details: { taskId, attached: true, blocked: blocked !== undefined, stalled: this.isStalled(job), ...(blocked !== undefined ? { question: blocked } : {}), policyRestored: restore, timeoutMs: policy.timeoutMs, persistent: policy.persistent, untilExit: policy.untilExit, stallMs: policy.stallMs, ...(policy.notifyOn ? { notifyOn: policy.notifyOn.source } : {}) },
		};
	}

	/** `monitor_stop`: kill the job's group and end its watch silently; `"all"` = everything running. */
	stop(params: MonitorStopParams): OpResult<{ stopped: string[] }> {
		const { taskId } = params;
		if (taskId === "all") {
			const running = this.jobs.running();
			const wsWatches = this.watches.list().filter((w) => !w.bash);
			if (running.length === 0 && wsWatches.length === 0) {
				return { text: "Nothing to stop: no running monitors.", details: { stopped: [] } };
			}
			for (const job of running) this.stopJob(job);
			for (const watch of wsWatches) this.endWs(watch);
			const stopped = [...running.map((job) => job.id), ...wsWatches.map((w) => w.core.id)];
			return { text: `Stopped ${stopped.length} monitor${stopped.length === 1 ? "" : "s"}: ${stopped.join(", ")}. Jobs killed (SIGTERM, SIGKILL after 5 s); watches ended without a notice.`, details: { stopped } };
		}
		const job = this.jobs.get(taskId);
		if (job) {
			if (job.state !== "running") {
				return { text: `${taskId} (${job.description}) already ended (${formatJobState(job, this.now)}); nothing to stop.`, details: { stopped: [] } };
			}
			this.stopJob(job);
			return { text: formatStopped({ id: taskId, description: job.description, kind: "job" }), details: { stopped: [taskId] } };
		}
		const watch = this.watches.get(taskId);
		if (watch) {
			this.endWs(watch);
			return { text: formatStopped({ id: taskId, description: watch.core.description, kind: "ws" }), details: { stopped: [taskId] } };
		}
		return { text: `No running monitor with taskId ${taskId}. Use monitor_list to see running watches.`, details: { stopped: [] } };
	}

	/** `monitor_list` and `/monitors`: jobs running first with their watch status, then the ws watches. */
	list(): OpResult<ReturnType<typeof monitorListDetails>> {
		const { jobs, ws } = this.overview();
		const now = this.now;
		return { text: formatMonitorList(jobs, ws, now, this.isStalled), details: monitorListDetails(jobs, ws, now, this.isStalled) };
	}

	/** One line per entry, in list order (what `/monitors` shows): jobs with their events and log paths, then the ws watches. */
	lines(): string[] {
		const { jobs, ws } = this.overview();
		const now = this.now;
		return [...jobs.map((job) => formatJobMonitorsLine(job, this.eventsDelivered(job.id), now, this.isStalled(job))), ...ws.map((w) => formatWsLine(w, now))];
	}

	/** `/monitors <id>`: the job's last log lines; an unknown id and a ws watch are answers, not throws. */
	detail(taskId: string): OpResult<{ taskId: string; found: boolean }> {
		const job = this.jobs.get(taskId);
		if (!job) {
			const watch = this.watches.get(taskId);
			if (watch && !watch.bash) return { text: `${taskId} (${watch.core.description}) is a WebSocket watch: it has no job and no log.`, details: { taskId, found: false } };
			return { text: `No job with taskId ${taskId}. /monitors lists the jobs of this session.`, details: { taskId, found: false } };
		}
		const tails = { stdout: tailLines(readLastLines(job.logs.stdout)), stderr: tailLines(readLastLines(job.logs.stderr)) };
		return { text: formatJobTail(job, tails, this.now), details: { taskId, found: true } };
	}

	/** Events a job's watches delivered so far: the ended ones' (kept) plus the attached one's. */
	eventsDelivered(taskId: string): number {
		const watch = this.watches.get(taskId);
		return (this.delivered.get(taskId) ?? 0) + (watch?.bash ? watch.core.events.eventCount : 0);
	}

	/** What the footer shows (`./footer.ts`): the jobs of this runtime with the job-level blocked flag and the watch-level stalled one. */
	footerJobs(): FooterJob[] {
		return this.jobs.list().map((job) => ({ id: job.id, description: job.description, startedAt: job.startedAt, endedAt: job.endedAt, state: job.state, exit: job.exit, blocked: job.blocked.blocked, stalled: this.isStalled(job) }));
	}

	/**
	 * The stalled flag is the active watch's (a policy, `stallMs` — `./stall-timer.ts`):
	 * up while that watch has seen `stallMs` of silence, down with the next
	 * line, gone when the watch ends. A running job with no watch is never stalled.
	 */
	private readonly isStalled = (job: JobRecord): boolean => job.state === "running" && (this.watches.get(job.id)?.bash?.stalled ?? false);

	/** Session shutdown: every watch ends without a notice and every running job is killed. */
	shutdown(): void {
		for (const watch of this.watches.list()) {
			if (watch.bash) watch.bash.dispose();
			else this.endWs(watch, "detached");
		}
		// Every handle on purpose, exited leaders included: their group still holds the orphan of a `cmd &`, which must not outlive the session.
		for (const handle of this.handles.values()) handle.kill();
		this.handles.clear();
		this.watches.clear();
	}

	private overview(): { jobs: JobRecord[]; ws: WatchCore[] } {
		return { jobs: this.jobs.list(), ws: this.watches.list().filter((w) => !w.bash).map((w) => w.core) };
	}

	private startBash(id: string, command: string, description: string, policy: WatchPolicy): Watch {
		const watch = createBashWatch({
			id,
			description,
			command,
			timeoutMs: policy.timeoutMs,
			logDirectory: this.options.logDirectory,
			pollMs: this.options.pollMs,
			flushMs: this.options.flushMs,
			maxWaitMs: this.options.maxWaitMs,
			quiet: policy,
			onStall: (silentMs) => this.onJobStall(id, silentMs),
			escalateMs: this.options.escalateMs,
			deliver: this.options.deliver,
			onEnded: (core) => this.onEnded(core),
			onExit: (exit) => this.jobs.recordExit(id, exit, this.now),
		});
		if (watch.pgid > 0) {
			// A job that could not be spawned has no record: nothing runs, nothing to attach to.
			const handle = watch.job;
			this.handles.set(id, handle);
			this.jobs.add({
				id,
				description,
				command,
				cwd: this.options.cwd ?? process.cwd(),
				pid: watch.pid,
				pgid: watch.pgid,
				startedAt: this.now,
				state: "running",
				exit: undefined,
				endedAt: undefined,
				logs: watch.logs,
				policy,
				blocked: notBlocked(),
				watch: { status: "attached" },
			});
			// The blocked flag is the job's: every line of the job reaches it, watch or not.
			handle.onLine((line, stream) => this.onJobLine(handle, id, line, stream));
		}
		this.watches.add({ core: watch.core, bash: watch });
		return { core: watch.core, bash: watch };
	}

	private startWs(id: string, url: string, description: string, policy: WatchPolicy): Watch {
		// The same quiet policy as a job's watch, minus stallMs: there is no job to be silent (no flag, no footer entry, no attach).
		const core = new WatchCore({ id, description, kind: "ws", flushMs: this.options.flushMs, maxWaitMs: this.options.maxWaitMs, untilExit: policy.untilExit, deliver: this.options.deliver, onEnded: (watch) => this.onEnded(watch) });
		const ws = new WebSocket(url);
		ws.addEventListener("message", (ev) => {
			const text = typeof ev.data === "string" ? ev.data : "[binary frame]";
			for (const line of text.split("\n")) {
				if (line.trim() && isEventLine(policy, line)) core.push(line);
			}
		});
		ws.addEventListener("close", () => core.finalize("socket closed"));
		ws.addEventListener("error", () => core.push("[socket error]"));
		core.armDeadline(policy.timeoutMs, () => {
			closeSocket(ws);
			core.finalize("deadline");
		});
		const watch = { core, ws };
		this.watches.add(watch);
		return watch;
	}

	/** Every watch end, noticed or not: forget it and record why on the job. */
	private onEnded(core: WatchCore): void {
		this.watches.remove(core.id);
		if (core.kind === "bash") {
			this.jobs.watchEnded(core.id, watchEndReason(core.endReason ?? "ended"));
			this.delivered.set(core.id, (this.delivered.get(core.id) ?? 0) + core.events.eventCount);
		}
	}

	/**
	 * One line of a running job, from either log, watched or not: it feeds the
	 * job's blocked flag (`./blocked.ts`); a raise becomes a `blocked` notice
	 * only through an attached watch. (A stall is the watch's own business:
	 * its timer sees the same line through its subscription.) A line read while the job is exiting
	 * (its last poll) or being killed (between monitor_stop and its close, the
	 * SIGTERM→SIGKILL window) is no raise: the exit notice carries it, and
	 * nobody can answer a process that is going. A blank line is no output at
	 * all (the watch treats it as no event too): it neither raises nor lowers.
	 */
	private onJobLine(handle: BashJob, id: string, line: string, stream: JobStream): void {
		if (!line.trim()) return;
		if (!handle.running) return;
		const job = this.jobs.get(id);
		if (!job || job.state !== "running") return;
		const question = feedLine(job.blocked, line);
		if (question === undefined) return;
		this.watches.get(id)?.core.blocked(question, stream === "stderr" ? `${STDERR_TAG} ${line}` : line);
	}

	/**
	 * A watch's stall timer fired (`stallMs` without a line; its flag is up
	 * by itself, once per silence): only a running job stalls, and the watch
	 * that detected it sends the `stalled` notice — always, whatever
	 * `untilExit` / `notifyOn` say. The job is never touched.
	 */
	private onJobStall(id: string, silentMs: number): void {
		const job = this.jobs.get(id);
		if (!job || job.state !== "running") return;
		this.watches.get(id)?.core.stalled(silentMs);
	}

	/** monitor_stop on a job: its watch ends silently, then the group is signalled and the job marked killed. */
	private stopJob(job: JobRecord): void {
		this.watches.get(job.id)?.bash?.end("stopped");
		this.handles.get(job.id)?.kill();
		this.jobs.recordKilled(job.id, this.now);
	}

	private endWs(watch: Watch, reason = "stopped"): void {
		closeSocket(watch.ws);
		watch.core.dispose(reason);
	}
}

/** Whether any policy parameter was given (then the whole policy comes from the call; none → the job's last policy is restored). */
function hasPolicyParams(params: WatchPolicyParams): boolean {
	return params.timeout_ms !== undefined || params.persistent !== undefined || params.notifyOn !== undefined || params.untilExit !== undefined || params.stallMs !== undefined;
}

function closeSocket(ws: WebSocket | undefined): void {
	try {
		ws?.close();
	} catch {
		// already closed
	}
}
