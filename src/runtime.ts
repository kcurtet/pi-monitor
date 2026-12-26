/**
 * The session's jobs and watches (Node only, no pi): the operations behind the
 * tools. `monitor` starts a job plus its watch (or a WebSocket watch);
 * `monitor_attach` adds a watch to a running job; `monitor_stop` kills jobs
 * and ends watches silently; `monitor_list` reports. The pure modules keep the
 * records (`./jobs.ts`) and build the text (`./registry.ts`, `./results.ts`,
 * `./notice.ts`); this module wires processes (`./bash-job.ts`,
 * `./bash-watch.ts`) and only gets `deliver` injected by the glue.
 */

import { type BashJob } from "./bash-job.ts";
import { createBashWatch, watchBashJob, type BashWatch } from "./bash-watch.ts";
import { notBlocked } from "./blocked.ts";
import { JobRegistry, watchEndReason, type JobExit, type JobRecord, type JobState } from "./jobs.ts";
import { formatJobEnded, lastLines } from "./notice.ts";
import type { LogPaths } from "./paths.ts";
import { resolveWatchPolicy, type PolicyDefaults, type WatchPolicy, type WatchPolicyParams } from "./policy.ts";
import { formatJobLine, formatJobState, formatMonitorList, formatWsLine, monitorListDetails, WatchRegistry } from "./registry.ts";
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
	flushMs?: number;
	escalateMs?: number;
	/** Test seam over the policy's default deadline (10 min); the maximum stays the 24 h constant. */
	defaultTimeoutMs?: number;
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
	start(params: MonitorStartParams): OpResult<{ taskId: string; kind: WatchCore["kind"]; source: "command" | "websocket"; timeoutMs: number; persistent: boolean; description: string; logs?: LogPaths }> {
		const hasCmd = params.command !== undefined;
		const hasWs = params.ws !== undefined;
		if (hasCmd === hasWs) throw new Error("Provide exactly one of `command` or `ws`.");
		if (params.ws !== undefined && !/^wss?:\/\//i.test(params.ws)) throw new Error("`ws` must be a ws:// or wss:// URL.");
		const policy = resolveWatchPolicy(params, this.policy);
		const id = this.nextId();
		const watch = params.command !== undefined ? this.startBash(id, params.command, params.description, policy) : this.startWs(id, params.ws!, params.description, policy);
		const logs = watch.bash?.logs;
		return {
			text: formatStarted({ id, description: params.description, kind: params.command !== undefined ? "command" : "websocket", policy, logs }),
			details: { taskId: id, kind: watch.core.kind, source: params.command !== undefined ? "command" : "websocket", timeoutMs: policy.timeoutMs, persistent: policy.persistent, description: params.description, ...(logs ? { logs } : {}) },
		};
	}

	/**
	 * `monitor_attach`: a new watch on a job of this runtime. An unknown id, an
	 * active watch (one per job) and an ended job (its exit and last lines
	 * instead) are answers, not throws.
	 */
	attach(params: MonitorAttachParams): OpResult<{ taskId: string; attached: boolean; policyRestored?: boolean; timeoutMs?: number; persistent?: boolean; state?: JobState; exit?: JobExit | null }> {
		const { taskId } = params;
		const job = this.jobs.get(taskId);
		const handle = this.handles.get(taskId);
		if (!job || !handle) {
			return { text: `No job with taskId ${taskId}. monitor_attach works on jobs started with monitor in this session (WebSocket watches have no job); use monitor_list to see them.`, details: { taskId, attached: false } };
		}
		if (job.state !== "running") {
			const tails = { stdout: lastLines(readLastLines(job.logs.stdout)), stderr: lastLines(readLastLines(job.logs.stderr)) };
			return { text: formatJobEnded(job, tails, this.now), details: { taskId, attached: false, state: job.state, exit: job.exit ?? null } };
		}
		if (this.watches.get(taskId)) {
			return { text: `${taskId} (${job.description}) already has an active watch — one watch per job. Its notices keep arriving; monitor_stop it first if you want a watch with another policy.`, details: { taskId, attached: false } };
		}
		const restore = params.timeout_ms === undefined && params.persistent === undefined;
		const policy = restore ? job.policy : resolveWatchPolicy(params, this.policy);
		this.jobs.setPolicy(taskId, policy);
		const watch = watchBashJob({
			job: handle,
			id: taskId,
			description: job.description,
			timeoutMs: policy.timeoutMs,
			pollMs: this.options.pollMs,
			flushMs: this.options.flushMs,
			deliver: this.options.deliver,
			onEnded: (core) => this.onEnded(core),
		});
		this.watches.add({ core: watch.core, bash: watch });
		this.jobs.watchAttached(taskId);
		return {
			text: formatAttachResult({ id: taskId, description: job.description, policy, runningMs: this.now - job.startedAt }),
			details: { taskId, attached: true, policyRestored: restore, timeoutMs: policy.timeoutMs, persistent: policy.persistent },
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
		return { text: formatMonitorList(jobs, ws, now), details: monitorListDetails(jobs, ws, now) };
	}

	/** One line per entry, in list order (what `/monitors` notifies). */
	lines(): string[] {
		const { jobs, ws } = this.overview();
		const now = this.now;
		return [...jobs.map((job) => formatJobLine(job, now)), ...ws.map((w) => formatWsLine(w, now))];
	}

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
			escalateMs: this.options.escalateMs,
			deliver: this.options.deliver,
			onEnded: (core) => this.onEnded(core),
			onExit: (exit) => this.jobs.recordExit(id, exit, this.now),
		});
		if (watch.pgid > 0) {
			// A job that could not be spawned has no record: nothing runs, nothing to attach to.
			this.handles.set(id, watch.job);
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
		}
		this.watches.add({ core: watch.core, bash: watch });
		return { core: watch.core, bash: watch };
	}

	private startWs(id: string, url: string, description: string, policy: WatchPolicy): Watch {
		const core = new WatchCore({ id, description, kind: "ws", deliver: this.options.deliver, onEnded: (watch) => this.onEnded(watch) });
		const ws = new WebSocket(url);
		ws.addEventListener("message", (ev) => {
			const text = typeof ev.data === "string" ? ev.data : "[binary frame]";
			for (const line of text.split("\n")) {
				if (line.trim()) core.push(line);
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
		if (core.kind === "bash") this.jobs.watchEnded(core.id, watchEndReason(core.endReason ?? "ended"));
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

function closeSocket(ws: WebSocket | undefined): void {
	try {
		ws?.close();
	} catch {
		// already closed
	}
}
