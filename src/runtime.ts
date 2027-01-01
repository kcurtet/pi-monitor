/**
 * The session's jobs and watches (Node only, no pi): the operations behind the
 * tools. `monitor` starts a job plus its watch (or a WebSocket watch);
 * `monitor_attach` adds a watch to a running job; `monitor_stop` kills jobs
 * and ends watches silently; `monitor_list` reports. The pure modules keep the
 * records (`./jobs.ts`) and build the text (`./registry.ts`, `./results.ts`,
 * `./notice.ts`); this module wires processes (`./bash-job.ts`,
 * `./bash-watch.ts`) and only gets `deliver` injected by the glue.
 *
 * Durable (spec R3): the records live in `jobs.json` beside the logs
 * (`./registry-store.ts`, data in the pure `./registry-file.ts`), saved on
 * every change and merged by record with whatever another pi session wrote.
 * `shutdown()` detaches the watches and never kills — the jobs outlive the
 * session; `reconcile()`, called at every `session_start`, reloads the file,
 * checks each running job (dead → `exited(unknown)`, blocked replay, TTL),
 * prunes the old terminal jobs and returns the `detached-jobs` notice.
 * Liveness is also checked whenever the jobs are listed — `list()`,
 * `lines()`, `detail()`, `footerJobs()` — for every running job this runtime
 * holds no handle for (`checkLiveness`), so a job that ended while nobody
 * watched does not read `running` until the next session start.
 */

import { observeJob, type BashJob, type JobStream } from "./bash-job.ts";
import { groupAlive } from "./job.ts";
import { createBashWatch, STDERR_TAG, watchBashJob, type BashWatch } from "./bash-watch.ts";
import { feedLine, notBlocked, questionText } from "./blocked.ts";
import { formatFooter, type FooterJob, type FooterSource } from "./footer.ts";
import { JobRegistry, UNKNOWN_EXIT, watchEndReason, type JobExit, type JobKillReason, type JobOwner, type JobRecord, type JobState } from "./jobs.ts";
import { formatDetachedJobs, formatJobEnded, lastLines, tailLines } from "./notice.ts";
import { abbreviateHome, cwdSuffix, logDirectory, type LogPaths } from "./paths.ts";
import { DEFAULT_TTL_MS, InvalidNotifyOn, isEventLine, notifyOnText, resolveTtlMs, resolveWatchPolicy, type PolicyDefaults, type PolicyRefusal, type RefusalResult, type TtlParams, type WatchPolicy, type WatchPolicyParams } from "./policy.ts";
import { detachedWatch, emptyRegistry, isPastTtl, merge, prunable, replayBlocked, replayLines, type RegistryFile } from "./registry-file.ts";
import { createRegistryStore, type RegistryStore } from "./registry-store.ts";
import { formatJobState, formatJobMonitorsLine, formatJobTail, formatMonitorList, formatWsLine, monitorListDetails, ownerSuffix, WatchRegistry } from "./registry.ts";
import { formatAttachResult, formatInvalidNotifyOn, formatStarted, formatStopped, MONITOR_LIST_NOTE } from "./results.ts";
import { readLastLines } from "./tail.ts";
import { createTaskIdAssigner } from "./task-id.ts";
import type { ExplorerDetail, ExplorerJob } from "./monitors-screen.ts";
import type { WidgetJob, WidgetState } from "./widget.ts";
import { WatchCore, type WatchCoreOptions } from "./watch-core.ts";

export interface MonitorRuntimeOptions {
	/** Formats and sends a notice (the glue: `pi.sendMessage`). */
	deliver: WatchCoreOptions["deliver"];
	/** Id assigner (`mon-N`); default: one counter per runtime. */
	nextId?: () => string;
	logDirectory?: string;
	/** The directory a job started here is recorded in (the registry's `cwd`); default: the process's cwd at the start. */
	cwd?: string;
	/**
	 * The session's working directory, read whenever the footer is rendered
	 * (the footer is scoped to it: a job recorded in another directory is
	 * shown in full only when this runtime touched it; every listing and result
	 * names such a job with its directory). Default: `process.cwd()`.
	 * A function, not the static `cwd` above: pi never changes directory, and
	 * a test pins it without touching the process.
	 */
	sessionCwd?: () => string;
	/**
	 * Who starts a job here (NUT-186): the pi session this runtime belongs to
	 * — `ctx.sessionManager.getSessionId()`, which the glue learns at
	 * `session_start`, hence a function — and, as a label, the herdr pane it
	 * runs in. Every job started here records it, and the `detached-jobs`
	 * notice of a session start lists this session's jobs only. Undefined
	 * until the glue knows it, or when none is given (a test, a job started
	 * before `session_start`): a job started then has no owner and is never
	 * announced.
	 */
	owner?: () => JobOwner | undefined;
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
	/** Called on every job line and on a stalled transition — the widget's last line and state move from there. */
	onEvent?: () => void;
	/** Arms a one-shot timer and returns its cancel function (default: an unref'd `setTimeout`). The job TTLs go through it, so a test can fire them. */
	setTimer?: (callback: () => void, ms: number) => () => void;
}

export interface MonitorStartParams extends WatchPolicyParams, TtlParams {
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

/** What every tool answers: the text the model reads plus a structured payload; `isError` (set on a refused parameter) makes pi flag the result as an error while the details stay. */
export interface OpResult<T = Record<string, unknown>> {
	text: string;
	details: T;
	isError?: boolean;
}

/** The widget's state of a job: its blocked flag, the watch's stalled one, and whether a watch is attached at all. */
function widgetState(job: Pick<FooterJob, "state" | "blocked" | "stalled">, watched: boolean): WidgetState {
	if (job.state !== "running") return "ended";
	if (job.blocked) return "blocked";
	if (job.stalled) return "stalled";
	return watched ? "running" : "quiet";
}

/** How an ended job ended, as the widget prints it after `ended`: `exit 0`, `exit unknown`, `signal TERM`, `killed(stopped)`, `killed(ttl)`. */
function jobOutcome(state: JobState, exit: JobExit | undefined, killReason: JobKillReason | undefined): string {
	if (state === "killed") return `killed(${killReason ?? "stopped"})`;
	if (exit?.signal) return `signal ${exit.signal}`;
	return `exit ${exit?.code ?? UNKNOWN_EXIT}`;
}

/** A refusal is told apart by `isError`, never by the shape of its details (see `refusal`). */
const isRefusal = (value: WatchPolicy | RefusalResult): value is RefusalResult => (value as { isError?: unknown }).isError === true;

interface Watch {
	core: WatchCore;
	bash?: BashWatch;
	ws?: WebSocket;
}

export class MonitorRuntime {
	readonly jobs = new JobRegistry();
	readonly watches = new WatchRegistry<Watch>();
	/** The process handle of every job started in this runtime (or observed by it: a job of another session it attached to or stopped), watched or not. */
	private readonly handles = new Map<string, BashJob>();
	/** The cancel functions of the armed TTL timers, per job. */
	private readonly ttlTimers = new Map<string, () => void>();
	/** The jobs this runtime did not start and observes (another session's): their exit is recorded only over a `running` record. */
	private readonly observed = new Set<string>();
	/**
	 * The ids this runtime touched — a job it started, attached a watch to,
	 * stopped or TTL-killed — kept for the footer: a job of another directory
	 * stays in this session's footer in full after its watch ended at the
	 * deadline and after the job ended, so it outlives the handle (released at
	 * `shutdown`) and the watch. It lives as long as the runtime.
	 */
	private readonly touched = new Set<string>();
	private readonly store: RegistryStore;
	private readonly setTimer: NonNullable<MonitorRuntimeOptions["setTimer"]>;
	/** When this runtime last shut down (saved in the registry); null until then. Informational only since NUT-186 — the file's `lastShutdownAt`, the latest shutdown of any session, is kept for the file's shape and for older files; what a session start compares its jobs' ends with is the per-session `shutdowns`. */
	private lastShutdownAt: number | null = null;
	/** When each pi session last shut down, by session id, as the registry knows them (this one's own written at `shutdown()`); what a session start compares its jobs' ends with. */
	private shutdowns: Record<string, number> = {};
	/** The next `mon-N` number: seeded from the registry file, so ids are not reused across sessions. */
	private counter = 0;
	/** False once `shutdown()` ran: a shut-down runtime records and saves nothing (the next session's reconcile does). */
	private shutDown = false;
	/** The footer shows running jobs plus the outcomes that happened since this runtime started (spec D10). */
	private readonly bootAt: number;
	/** Events already delivered by the watches that ended on a job (the attached watch's are still on its core). */
	private readonly delivered = new Map<string, number>();
	/** The last line each job printed (stderr tagged), as the widget shows it: kept after the job ended. */
	private readonly lastLines = new Map<string, string>();
	/** Lines the overflow cap dropped over the watches that ended on a job (the attached watch's are still on its core). */
	private readonly droppedLines = new Map<string, number>();
	private readonly options: MonitorRuntimeOptions;
	private readonly nextId: () => string;
	private readonly policy: PolicyDefaults;

	constructor(options: MonitorRuntimeOptions) {
		this.options = options;
		this.nextId = options.nextId ?? createTaskIdAssigner();
		this.policy = { defaultMs: options.defaultTimeoutMs };
		this.store = createRegistryStore(options.logDirectory ?? logDirectory());
		this.setTimer = options.setTimer ?? ((callback, ms) => {
			const timer = setTimeout(callback, ms);
			timer.unref?.();
			return () => clearTimeout(timer);
		});
		this.bootAt = this.now;
	}

	private get now(): number {
		return (this.options.now ?? Date.now)();
	}

	/** The session's directory at this moment: the seam the footer and every listing compare the jobs' cwds with. */
	private get sessionCwd(): string {
		return this.options.sessionCwd?.() ?? process.cwd();
	}

	/** The pi session behind this runtime, as the glue knows it now: the owner of every job started here. */
	private get owner(): JobOwner | undefined {
		return this.options.owner?.();
	}

	/** Whether a job is this session's own: started by the pi session this runtime belongs to (a record without an owner is nobody's). */
	private owns(job: JobRecord): boolean {
		const owner = this.owner;
		return owner !== undefined && job.owner?.sessionId === owner.sessionId;
	}

	/** A job's id as a result names it: `mon-2 [~/dev/b] [session x]` when the job is not the session's — another directory, another session's — the bare id otherwise. */
	private named(job: JobRecord): string {
		return `${job.id}${cwdSuffix(job.cwd, this.sessionCwd, " ")}${ownerSuffix(job.owner, this.sessionId, " ")}`;
	}

	/** This runtime's pi session id, when the glue gave it one: what the listings compare a job's owner with. */
	private get sessionId(): string | undefined {
		return this.owner?.sessionId;
	}

	/** `monitor`: start a job (or a ws watch) and its watch. */
	start(params: MonitorStartParams): OpResult<{ taskId: string; kind: WatchCore["kind"]; source: "command" | "websocket"; timeoutMs: number; persistent: boolean; description: string; untilExit: boolean; stallMs?: number; notifyOn?: string; logs?: LogPaths; ttlMs?: number; expiresAt?: number }> {
		const hasCmd = params.command !== undefined;
		const hasWs = params.ws !== undefined;
		if (hasCmd === hasWs) throw new Error("Provide exactly one of `command` or `ws`.");
		if (params.ws !== undefined && !/^wss?:\/\//i.test(params.ws)) throw new Error("`ws` must be a ws:// or wss:// URL.");
		this.refresh(); // ids come from the merged registry: a job another session started is never overwritten by a colliding id
		// The TTL is the job's, fixed at birth (an invalid one throws here, before anything is started); the watch deadline never outlives it (spec R4).
		const ttlMs = hasCmd ? resolveTtlMs(params.ttl_ms) : undefined;
		// An invalid notifyOn is an error result, before anything is started.
		const resolved = this.policyOrRefusal(params, ttlMs === undefined ? this.policy : { ...this.policy, maxMs: ttlMs }, "Nothing was started.");
		if (isRefusal(resolved)) return this.refusal(resolved);
		const policy = hasCmd ? resolved : { ...resolved, stallMs: 0 }; // stallMs promises a stalled job: a ws watch has none and ignores it, so its effective policy drops it, and the text and details follow
		const id = this.freshId();
		const watch = hasCmd ? this.startBash(id, params.command!, params.description, policy, ttlMs!) : this.startWs(id, params.ws!, params.description, policy);
		const logs = watch.bash?.logs;
		const job = this.jobs.get(id);
		if (job) {
			this.options.onJobsChanged?.();
			this.armTtl(id, ttlMs!);
		}
		return {
			text: formatStarted({ id, description: params.description, kind: hasCmd ? "command" : "websocket", policy, logs, ttlMs }),
			details: {
				taskId: id,
				kind: watch.core.kind,
				source: hasCmd ? "command" : "websocket",
				timeoutMs: policy.timeoutMs,
				persistent: policy.persistent,
				description: params.description,
				untilExit: policy.untilExit,
				...(watch.bash ? { stallMs: policy.stallMs } : {}),
				...(policy.notifyOn ? { notifyOn: notifyOnText(policy.notifyOn) } : {}),
				...(logs ? { logs } : {}),
				...(job?.ttlMs !== undefined ? { ttlMs: job.ttlMs, expiresAt: expiresAtMs(job) } : {}),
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
		this.refresh();
		const job = this.jobs.get(taskId);
		if (!job) {
			return { text: `No job with taskId ${taskId}. monitor_attach works on jobs in the registry (WebSocket watches have no job); use monitor_list to see them.`, details: { taskId, attached: false, blocked: false, stalled: false } };
		}
		if (job.state !== "running" || !groupAlive(job.pgid)) {
			if (job.state === "running") this.recordGone(job); // the record said running, the process is not: it ended while nobody watched
			const tails = { stdout: lastLines(readLastLines(job.logs.stdout)), stderr: lastLines(readLastLines(job.logs.stderr)) };
			return { text: formatJobEnded(job, tails, this.now, this.sessionCwd, this.sessionId), details: { taskId, attached: false, blocked: false, stalled: false, state: job.state, exit: job.exit ?? null } };
		}
		const handle = this.handles.get(taskId) ?? this.observe(job);
		if (this.observed.has(taskId)) this.replayBlockedFlag(job); // a job of another session: its flag is read from its logs (the record's may be stale)
		if (this.watches.get(taskId)) {
			return { text: `${this.named(job)} (${job.description}) already has an active watch — one watch per job. Its notices keep arriving; monitor_stop it first if you want a watch with another policy.`, details: { taskId, attached: false, blocked: job.blocked.blocked, stalled: this.isStalled(job) } };
		}
		const restore = !hasPolicyParams(params);
		// An invalid notifyOn is an error result, before the watch exists: the job's policy is left as it was.
		const resolved = restore ? job.policy : this.policyOrRefusal(params, this.policy, `No watch was created for ${taskId}; its policy is untouched.`);
		if (isRefusal(resolved)) return this.refusal(resolved, { taskId, attached: false });
		const policy = resolved;
		this.jobs.setPolicy(taskId, policy, this.now);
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
		this.jobs.watchAttached(taskId, this.now);
		this.persist();
		const blocked = job.blocked.blocked ? job.blocked.question : undefined;
		return {
			text: formatAttachResult({ id: taskId, description: job.description, policy, runningMs: this.now - job.startedAt, blocked, cwd: job.cwd, owner: job.owner }, this.sessionCwd, this.sessionId),
			details: { taskId, attached: true, blocked: blocked !== undefined, stalled: this.isStalled(job), ...(blocked !== undefined ? { question: blocked } : {}), policyRestored: restore, timeoutMs: policy.timeoutMs, persistent: policy.persistent, untilExit: policy.untilExit, stallMs: policy.stallMs, ...(policy.notifyOn ? { notifyOn: notifyOnText(policy.notifyOn) } : {}) },
		};
	}

	/** The watch policy of a call, or the error result the tool answers when its `notifyOn` does not compile; the other parameter checks still throw. */
	private policyOrRefusal(params: WatchPolicyParams, defaults: PolicyDefaults, consequence: string): WatchPolicy | RefusalResult {
		try {
			return resolveWatchPolicy(params, defaults);
		} catch (err) {
			if (err instanceof InvalidNotifyOn) return formatInvalidNotifyOn(err, consequence);
			throw err;
		}
	}

	/**
	 * The refusal as an answer of either tool: `isError` is what tells it apart (pi flags the
	 * result, scripts read `parameter` / `pattern` / `reason`), so the tools' return types keep
	 * their success shape and the refusal's details are typed `never` here to pass for it.
	 */
	private refusal(refusal: RefusalResult, extra: Partial<PolicyRefusal> = {}): OpResult<never> {
		return { ...refusal, details: { ...refusal.details, ...extra } as never };
	}

	/** `monitor_stop`: kill the job's group and end its watch silently; `"all"` = everything running. */
	stop(params: MonitorStopParams): OpResult<{ stopped: string[] }> {
		const { taskId } = params;
		this.refresh();
		if (taskId === "all") {
			const running = this.jobs.running();
			const wsWatches = this.watches.list().filter((w) => !w.bash);
			if (running.length === 0 && wsWatches.length === 0) {
				return { text: "Nothing to stop: no running monitors.", details: { stopped: [] } };
			}
			for (const job of running) this.stopJob(job);
			for (const watch of wsWatches) this.endWs(watch);
			const stopped = [...running.map((job) => job.id), ...wsWatches.map((w) => w.core.id)];
			const named = [...running.map((job) => this.named(job)), ...wsWatches.map((w) => w.core.id)];
			return { text: `Stopped ${stopped.length} monitor${stopped.length === 1 ? "" : "s"}: ${named.join(", ")}. Jobs killed (SIGTERM, SIGKILL after 5 s); watches ended without a notice.`, details: { stopped } };
		}
		const job = this.jobs.get(taskId);
		if (job) {
			if (job.state !== "running") {
				return { text: `${this.named(job)} (${job.description}) already ended (${formatJobState(job, this.now)}); nothing to stop.`, details: { stopped: [] } };
			}
			if (!groupAlive(job.pgid)) {
				this.recordGone(job);
				return { text: `${this.named(job)} (${job.description}) already ended (${formatJobState(job, this.now)}); nothing to stop.`, details: { stopped: [] } };
			}
			this.stopJob(job, "stopped");
			return { text: formatStopped({ id: taskId, description: job.description, kind: "job", cwd: job.cwd, owner: job.owner }, this.sessionCwd, this.sessionId), details: { stopped: [taskId] } };
		}
		const watch = this.watches.get(taskId);
		if (watch) {
			this.endWs(watch);
			return { text: formatStopped({ id: taskId, description: watch.core.description, kind: "ws" }), details: { stopped: [taskId] } };
		}
		return { text: `No running monitor with taskId ${taskId}. Use monitor_list to see running watches.`, details: { stopped: [] } };
	}

	/** `monitor_list` and `/monitors`: jobs running first with their watch status, then the ws watches — every session's jobs (one registry), a job another session started named with its owner. The text ends with `MONITOR_LIST_NOTE` when the listing checked a job this runtime holds no handle for. */
	list(): OpResult<ReturnType<typeof monitorListDetails>> {
		this.refresh();
		const checked = this.checkLiveness();
		const { jobs, ws } = this.overview();
		const now = this.now;
		const text = formatMonitorList(jobs, ws, now, this.isStalled, this.sessionCwd, this.sessionId);
		return { text: checked > 0 ? `${text}\n${MONITOR_LIST_NOTE}` : text, details: monitorListDetails(jobs, ws, now, this.isStalled) };
	}

	/** One line per entry, in list order (what `/monitors` shows): jobs with their events and log paths, then the ws watches. */
	lines(): string[] {
		this.refresh();
		this.checkLiveness();
		const { jobs, ws } = this.overview();
		const now = this.now;
		return [...jobs.map((job) => formatJobMonitorsLine(job, this.eventsDelivered(job.id), now, this.isStalled(job), this.sessionCwd, this.sessionId)), ...ws.map((w) => formatWsLine(w, now))];
	}

	/** `/monitors <id>`: the job's last log lines; an unknown id and a ws watch are answers, not throws. */
	detail(taskId: string): OpResult<{ taskId: string; found: boolean }> {
		this.refresh();
		this.checkLiveness();
		const job = this.jobs.get(taskId);
		if (!job) {
			const watch = this.watches.get(taskId);
			if (watch && !watch.bash) return { text: `${taskId} (${watch.core.description}) is a WebSocket watch: it has no job and no log.`, details: { taskId, found: false } };
			return { text: `No job with taskId ${taskId}. /monitors lists the jobs of the registry.`, details: { taskId, found: false } };
		}
		return { text: formatJobTail(job, this.readTails(job), this.now), details: { taskId, found: true } };
	}

	/** The job's last `MONITORS_TAIL_LINES` per log. */
	private readTails(job: JobRecord): { stdout: string[]; stderr: string[] } {
		return { stdout: tailLines(readLastLines(job.logs.stdout)), stderr: tailLines(readLastLines(job.logs.stderr)) };
	}

	/**
	 * What the `/monitors` explorer shows (`./monitors-screen.ts`): **every**
	 * job of the registry — the user's list, other sessions' and directories'
	 * included, no owner on the line — as the widget's view plus the blocked
	 * question. WebSocket watches have no job and no line.
	 */
	explorerJobs(): ExplorerJob[] {
		this.refresh(); // the registry as it is on disk: a job another session started is listed (as `lines()` and `list()` do)
		this.checkLiveness();
		return this.jobs.list().map((job) => ({
			id: job.id,
			description: job.description,
			state: widgetState({ state: job.state, blocked: job.blocked.blocked, stalled: this.isStalled(job) }, this.watches.get(job.id) !== undefined),
			startedAt: job.startedAt,
			endedAt: job.endedAt,
			lastLine: this.lastLines.get(job.id),
			outcome: job.state === "running" ? undefined : jobOutcome(job.state, job.exit, job.killReason),
			dropped: 0,
			question: job.blocked.blocked ? questionText(job.blocked.question) : undefined,
		}));
	}

	/** The explorer's detail of a job: its description, where it runs and the two tails; undefined for an unknown id. */
	detailLines(taskId: string): ExplorerDetail | undefined {
		this.refresh();
		this.checkLiveness();
		const job = this.jobs.get(taskId);
		if (!job) return undefined;
		return { description: job.description, cwd: abbreviateHome(job.cwd ?? "unknown"), ...this.readTails(job) };
	}

	/** Events a job's watches delivered so far: the ended ones' (kept) plus the attached one's. */
	eventsDelivered(taskId: string): number {
		const watch = this.watches.get(taskId);
		return (this.delivered.get(taskId) ?? 0) + (watch?.bash ? watch.core.events.eventCount : 0);
	}

	/**
	 * What the footer shows (`./footer.ts`): the jobs **about this session** —
	 * recorded in the session's directory, touched by this runtime, or recorded
	 * without a directory (a defensive default: never hidden) — with the
	 * job-level blocked flag and the watch-level stalled one, each still under
	 * the footer's own rule: running now, or ended since this runtime started.
	 * Plus how many other jobs are running: the footer collapses them into one
	 * count. A job of another directory that ended without this runtime
	 * touching it is in neither (it is in `monitor_list` / `/monitors`).
	 *
	 * Nothing is reloaded here while every such job is alive — the tick
	 * reads memory (a job another session started since is in neither half
	 * until this session's next tool call) — but the running jobs without a
	 * handle are checked (`checkLiveness`): the tick is what finds a job that
	 * ended while nobody watched when no tool is called; one found dead costs
	 * one reload (the owner's record, if any, wins) and is recorded once, and
	 * the line of this very render already carries its outcome.
	 */
	footerJobs(): FooterSource {
		this.checkLiveness();
		const sessionCwd = this.sessionCwd;
		const jobs: FooterJob[] = [];
		let elsewhere = 0;
		for (const job of this.jobs.list()) {
			const recorded: string | undefined = job.cwd; // the stored shape is not validated: a record may carry none
			if (recorded !== undefined && recorded !== sessionCwd && !this.touched.has(job.id)) {
				if (job.state === "running") elsewhere++;
				continue;
			}
			if (job.state === "running" || (job.endedAt ?? 0) >= this.bootAt) jobs.push({ id: job.id, description: job.description, startedAt: job.startedAt, endedAt: job.endedAt, state: job.state, exit: job.exit, blocked: job.blocked.blocked, stalled: this.isStalled(job) });
		}
		return { jobs, elsewhere };
	}

	/**
	 * What the monitors widget shows (`./widget.ts`): the jobs about this
	 * session — the footer's set: running now, or ended since this runtime
	 * started, so an end is seen before it leaves — as `WidgetJob`s. The
	 * state is the strongest fact first: `blocked` (the job's flag), then
	 * `stalled` (the watch's), then `running` under an attached watch or
	 * `quiet` without one (deadline, detached, another session's job), then
	 * `ended` with its outcome. WebSocket watches have no job and no line.
	 */
	widgetJobs(): WidgetJob[] {
		return this.footerJobs().jobs.map((job) => ({
			id: job.id,
			description: job.description,
			state: widgetState(job, this.watches.get(job.id) !== undefined),
			startedAt: job.startedAt,
			endedAt: job.endedAt,
			lastLine: this.lastLines.get(job.id),
			outcome: job.state === "running" ? undefined : jobOutcome(job.state, job.exit, this.jobs.get(job.id)?.killReason),
			dropped: (this.droppedLines.get(job.id) ?? 0) + (this.watches.get(job.id)?.bash?.core.events.dropped ?? 0),
		}));
	}

	/**
	 * The stalled flag is the active watch's (a policy, `stallMs` — `./stall-timer.ts`):
	 * up while that watch has seen `stallMs` of silence, down with the next
	 * line, gone when the watch ends. A running job with no watch is never stalled.
	 */
	private readonly isStalled = (job: JobRecord): boolean => job.state === "running" && (this.watches.get(job.id)?.bash?.stalled ?? false);

	/**
	 * Session shutdown (exit, `/reload`, `/new`, `/resume`): every watch ends
	 * `detached`, without a notice, and **no job is killed** — a job lives in
	 * its own session and process group and outlives pi; the next
	 * `session_start` reconciles it (spec R3). The TTL timers go with the
	 * runtime: a job past its TTL is killed at that reconcile. The shutdown
	 * time is recorded in the registry — under this session's id (NUT-186):
	 * what its next start compares its jobs' ends with.
	 */
	shutdown(): void {
		if (this.shutDown) return;
		this.shutDown = true;
		for (const watch of this.watches.list()) {
			if (watch.bash) watch.bash.end("detached");
			else this.endWs(watch, "detached");
		}
		for (const cancel of this.ttlTimers.values()) cancel();
		this.ttlTimers.clear();
		for (const handle of this.handles.values()) handle.release(); // stop reading and listening: the processes go on, this runtime does not
		this.handles.clear();
		this.watches.clear();
		this.lastShutdownAt = this.now;
		if (this.sessionId !== undefined) this.shutdowns[this.sessionId] = this.lastShutdownAt;
		this.writeRegistry();
	}

	/**
	 * `session_start` (startup, reload, new, resume, fork): reload the
	 * registry file and merge it (jobs of other sessions and of earlier
	 * runtimes), end every loaded watch as `detached` (a watch cannot survive
	 * its runtime), check every running job — dead → `exited(unknown)`, its
	 * logs kept; blocked marker replayed from its last lines; past its TTL →
	 * killed and `killed(ttl)` — prune the terminal jobs older than 24 h
	 * (with their logs), save, and return the informational `detached-jobs`
	 * notice: **this session's own jobs** (NUT-186, `owner`) — the ones still
	 * running and the ones that ended since this session's own last shutdown —
	 * or undefined when there is nothing to list. A job another session
	 * started, or one from before owners were recorded, is reconciled like any
	 * other but announced to nobody here. Nothing is watched again (spec D2):
	 * the notice carries the `monitor_attach` hint.
	 */
	reconcile(): OpResult<{ reason: "detached-jobs"; running: DetachedJob[]; ended: DetachedJob[] }> | undefined {
		const now = this.now;
		const disk = this.store.load(); // corrupt → undefined (kept aside): an empty registry, no crash
		const merged = merge(disk ?? emptyRegistry(), this.file());
		this.lastShutdownAt = merged.lastShutdownAt;
		this.shutdowns = merged.shutdowns ?? {};
		this.counter = Math.max(this.counter, merged.nextId - 1);
		// A loaded `attached` watch belongs to a runtime that is gone: it reads `detached` from here on. The stamp is
		// left alone on purpose — a live session watching that job keeps its own view (a tie in the merge favours memory).
		this.jobs.replaceAll(merged.jobs.map((job) => ({ ...job, watch: detachedWatch(job.watch) })));
		for (const job of this.jobs.list()) {
			if (job.state !== "running") continue;
			if (!groupAlive(job.pgid)) {
				this.recordGone(job); // its exit code is unknowable: it ended while no runtime watched it
				continue;
			}
			this.replayBlockedFlag(job);
			if (isPastTtl(job, now)) this.killJob(job, "ttl", now);
		}
		for (const job of prunable(this.jobs.list(), now)) {
			this.store.removeLogs(job);
			this.jobs.remove(job.id);
		}
		this.store.save(this.file()); // the merged truth, pruned: merging again would bring the pruned records back from disk
		this.options.onJobsChanged?.();
		const all = this.jobs.list();
		const mine = all.filter((job) => this.owns(job));
		const running = mine.filter((job) => job.state === "running");
		// This session's own last shutdown; none recorded (a first start, or pi crashed: no session_shutdown) → every ended job of its own the registry still lists.
		const since = (this.sessionId !== undefined ? this.shutdowns[this.sessionId] : undefined) ?? 0;
		const ended = mine.filter((job) => job.state !== "running" && (job.endedAt ?? 0) >= since);
		const text = formatDetachedJobs(running, ended, now, this.sessionCwd);
		if (text === undefined) return undefined;
		const view = (job: JobRecord) => ({ taskId: job.id, description: job.description, state: job.state, pid: job.pid, pgid: job.pgid, exit: job.exit ?? null, ...(job.killReason ? { killReason: job.killReason } : {}), ttlMs: job.ttlMs, expiresAt: expiresAtMs(job), startedAt: job.startedAt, endedAt: job.endedAt ?? null, logs: job.logs });
		return { text, details: { reason: "detached-jobs", running: running.map(view), ended: ended.map(view) } };
	}

	private overview(): { jobs: JobRecord[]; ws: WatchCore[] } {
		return { jobs: this.jobs.list(), ws: this.watches.list().filter((w) => !w.bash).map((w) => w.core) };
	}

	private startBash(id: string, command: string, description: string, policy: WatchPolicy, ttlMs: number): Watch {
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
			onExit: (exit) => this.recordExit(id, exit),
		});
		if (watch.pgid > 0) {
			// A job that could not be spawned has no record: nothing runs, nothing to attach to.
			const handle = watch.job;
			const owner = this.owner;
			this.handles.set(id, handle);
			this.touched.add(id); // started here: this session's footer shows it, whatever directory it is recorded in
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
				ttlMs,
				updatedAt: this.now,
				blocked: notBlocked(),
				watch: { status: "attached" },
				...(owner ? { owner } : {}), // who started it: the session whose next start is told about it
			});
			this.persist();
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
			this.jobs.watchEnded(core.id, watchEndReason(core.endReason ?? "ended"), this.now);
			this.delivered.set(core.id, (this.delivered.get(core.id) ?? 0) + core.events.eventCount);
			this.droppedLines.set(core.id, (this.droppedLines.get(core.id) ?? 0) + core.events.dropped);
			if (!this.shutDown) this.persist();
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
		const job = this.jobs.get(id);
		if (!job) return;
		// The last line first, before the guards: a line read at the exit poll (the handle no longer running) is still the job's last one.
		this.lastLines.set(id, stream === "stderr" ? `${STDERR_TAG} ${line}` : line);
		this.options.onEvent?.();
		if (!handle.running) return;
		if (job.state !== "running") return;
		const before = job.blocked.blocked ? job.blocked.question : undefined;
		const question = feedLine(job.blocked, line);
		if (question === undefined) {
			if (before !== undefined) {
				this.blockedChanged(id); // lowered: a transition of the job's flag, persisted like a raise
				this.options.onEvent?.();
			}
			return;
		}
		this.blockedChanged(id);
		this.options.onEvent?.(); // after the raise: the widget renders `blocked`, not the state the line found
		this.watches.get(id)?.core.blocked(question, stream === "stderr" ? `${STDERR_TAG} ${line}` : line);
	}

	/** The blocked flag as the job's last lines tell it (spec R3): a marker with no later line leaves it up. Used at session start and when attaching to a job this runtime did not start. */
	private replayBlockedFlag(job: JobRecord): void {
		if (job.state !== "running") return;
		job.blocked = replayBlocked({ stdout: replayLines(readLastLines(job.logs.stdout)), stderr: replayLines(readLastLines(job.logs.stderr)) });
	}

	/** The blocked flag is a fact of the job: every transition (raise, re-raise with a new question, lower) is saved at once with its stamp, so another session never shows a stale ⛔. */
	private blockedChanged(id: string): void {
		this.jobs.touch(id, this.now);
		this.persist();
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
		this.options.onEvent?.(); // the widget's state changes: running/quiet → stalled
	}

	/** monitor_stop on a job: its watch ends silently, then the group is signalled and the job marked killed. */
	private stopJob(job: JobRecord, reason: JobKillReason = "stopped"): void {
		this.watches.get(job.id)?.bash?.end("stopped");
		this.killJob(job, reason, this.now);
	}

	/**
	 * Signals the job's group (through the existing escalation path — also
	 * for a job this runtime did not start) and records it `killed(reason)`.
	 * A stop is silent (the watch ends `stopped`); the TTL ends the watch
	 * with one final notice saying why (`killed(ttl)`) — the job was killed
	 * while the agent may be waiting on it, so it must hear it.
	 */
	private killJob(job: JobRecord, reason: JobKillReason, now: number): void {
		this.ttlTimers.get(job.id)?.();
		this.ttlTimers.delete(job.id);
		(this.handles.get(job.id) ?? this.observe(job)).kill();
		this.jobs.recordKilled(job.id, now, reason);
		const watch = this.watches.get(job.id)?.bash;
		if (watch) {
			if (reason === "ttl") watch.exitKilled("killed(ttl)");
			else watch.end("stopped");
		}
		this.persist();
	}

	/** The record says running but the process is gone: it ended while no runtime watched it — recorded `exited` with an unknown exit, logs kept. */
	private recordGone(job: JobRecord): void {
		this.ttlTimers.get(job.id)?.();
		this.ttlTimers.delete(job.id);
		this.jobs.recordExit(job.id, UNKNOWN_EXIT, this.now);
		this.persist();
	}

	/**
	 * List-time liveness: every `running` record this runtime holds no
	 * process handle for — a job another runtime started, or one whose handle
	 * went with a shutdown — is checked against the process table, one
	 * `kill(-pgid, 0)` each; one whose group is gone ended while nobody watched
	 * and is recorded `exited(unknown)` through `recordGone`, the path the
	 * session start uses. Once per job: the record leaves `running`, so the
	 * next call finds nothing to check for it. A job with a handle is none of
	 * this check's business (its handle reports the exit, with its code); a
	 * record whose pgid is not one a process group can have is left alone
	 * (`groupAlive` would answer false for it, and a record must never turn
	 * `exited` on that).
	 *
	 * The alive path reloads nothing — the footer tick, which calls this on
	 * whatever memory it has, stays file-free there. The dead path reloads
	 * first: the memory may be stale (the session that holds the handle may
	 * have recorded the real exit since this runtime last read the file), and
	 * a record that is no longer `running` on disk is not ours to record —
	 * `recordGone` over a stale `running` object would out-stamp the owner's
	 * `exit 0` and replace it with `unknown`. One extra load per dead job.
	 * Returns how many jobs were checked.
	 */
	private checkLiveness(): number {
		if (this.shutDown) return 0; // a shut-down runtime records and saves nothing
		let checked = 0;
		for (const job of this.jobs.running()) {
			if (this.handles.has(job.id) || !probeablePgid(job.pgid)) continue;
			checked++;
			if (groupAlive(job.pgid)) continue;
			this.refresh(); // never overwritten from here: the record as it is now, not as this runtime last saw it
			const current = this.jobs.get(job.id);
			if (current?.state === "running") this.recordGone(current);
		}
		return checked;
	}

	private recordExit(id: string, exit: JobExit): void {
		if (this.shutDown) return; // a dead runtime writes nothing: the next session's reconcile records it
		this.refresh(); // the record may already be terminal on disk (another session stopped it, a reconcile found it gone): never overwritten from here
		if (this.jobs.get(id)?.state !== "running") {
			this.jobs.recordExit(id, exit, this.now); // already terminal: `JobRegistry.recordExit` keeps the state, only `exit` may land
			return;
		}
		this.ttlTimers.get(id)?.();
		this.ttlTimers.delete(id);
		this.jobs.recordExit(id, exit, this.now);
		this.persist();
	}

	/** A job this runtime did not start, observed from here on: its logs from their end, its liveness polled, its exit recorded. */
	private observe(job: JobRecord): BashJob {
		const existing = this.handles.get(job.id);
		if (existing) return existing;
		const handle = observeJob({ id: job.id, pid: job.pid, pgid: job.pgid, logs: job.logs, pollMs: this.options.pollMs, escalateMs: this.options.escalateMs });
		this.observed.add(job.id);
		this.touched.add(job.id); // taken in hand from here (a watch attached, a stop or a TTL kill): this session's footer keeps it
		handle.onExit((exit) => this.recordExit(job.id, exit));
		handle.onLine((line, stream) => this.onJobLine(handle, job.id, line, stream));
		this.handles.set(job.id, handle);
		return handle;
	}

	/** The job's TTL timer: at `startedAt + ttlMs` the job is killed through the group-kill path and recorded `killed(ttl)` (spec R3). */
	private armTtl(id: string, ttlMs: number): void {
		const startedAt = this.jobs.get(id)?.startedAt ?? this.now;
		const cancel = this.setTimer(() => {
			this.ttlTimers.delete(id);
			const job = this.jobs.get(id);
			if (!job || this.shutDown || job.state !== "running") return;
			this.killJob(job, "ttl", this.now);
		}, Math.max(0, startedAt + ttlMs - this.now));
		this.ttlTimers.set(id, cancel);
	}

	/** A free `mon-N`: above every id the registry knows (other sessions' included) and above this runtime's own counter. */
	private freshId(): string {
		for (;;) {
			const id = this.nextId();
			const n = Number(/^mon-(\d+)$/.exec(id)?.[1]);
			if (Number.isFinite(n)) this.counter = Math.max(this.counter, n);
			if (!this.jobs.has(id)) return id;
		}
	}

	/** The in-memory registry as the file sees it. */
	private file(): RegistryFile {
		return { version: 1, lastShutdownAt: this.lastShutdownAt, shutdowns: this.shutdowns, nextId: this.counter + 1, jobs: this.jobs.list() };
	}

	/** Saves the registry (a live runtime only), merged record by record with what is on disk: another session's jobs and newer records survive this save. */
	private persist(): void {
		if (this.shutDown) return;
		this.writeRegistry();
	}

	private writeRegistry(): void {
		const disk = this.store.load();
		const merged = merge(disk ?? emptyRegistry(), this.file());
		this.store.save(merged);
	}

	/** Reloads the registry file and merges it into memory (a record from the disk wins when it is newer): the tools see other sessions' jobs. */
	private refresh(): void {
		const disk = this.store.load();
		if (!disk) return;
		const merged = merge(disk, this.file());
		this.lastShutdownAt = merged.lastShutdownAt;
		this.shutdowns = merged.shutdowns ?? {};
		this.counter = Math.max(this.counter, merged.nextId - 1);
		this.jobs.replaceAll(merged.jobs);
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

/** A record's pgid that may be probed (`kill(-pgid, 0)`): a positive integer up to `0x7fff_ffff` — Node's `process.kill` accepts an int32 and throws beyond it (its bound, not a pid_t maximum: no pid gets near it), and `groupAlive` would read that throw as dead. Anything else — 0 (never spawned), absent, fractional, out of range — is left alone rather than found dead. */
function probeablePgid(pgid: number): boolean {
	return Number.isInteger(pgid) && pgid > 0 && pgid <= 0x7fff_ffff;
}

function expiresAtMs(job: JobRecord): number {
	return job.startedAt + (job.ttlMs ?? DEFAULT_TTL_MS);
}

/** What the `detached-jobs` details say per job. */
export interface DetachedJob {
	taskId: string;
	description: string;
	state: JobState;
	pid: number;
	pgid: number;
	exit: JobExit | null;
	killReason?: JobKillReason;
	ttlMs?: number;
	expiresAt: number;
	startedAt: number;
	endedAt: number | null;
	logs: LogPaths;
}

function closeSocket(ws: WebSocket | undefined): void {
	try {
		ws?.close();
	} catch {
		// already closed
	}
}
