/**
 * The registry file (pure: no pi, no Node I/O): the jobs of the in-memory
 * registry (`./jobs.ts`) as versioned JSON text, parsed back, and merged —
 * the durable half of spec R3. The reading and writing of the file, and the
 * atomic replace, are `./registry-store.ts` (Node); this module only turns
 * data into data.
 *
 * Shape: `{ version: 1, lastShutdownAt, nextId, jobs: [...] }`, one entry
 * per job record. A record's `policy.notifyOn` is a `RegExp` in memory and
 * travels as its text (`notifyOnText`: the bare source, or `/source/flags`),
 * recompiled on load through the same grammar the tool parameter takes.
 * Every record
 * carries `updatedAt`; `merge` resolves an id present on both sides in favour
 * of the higher stamp — the last writer of a *record* wins, never the last
 * writer of the file, so a job another pi session added is never lost.
 *
 * Also here, pure: when a job's TTL is past, and which jobs pruning removes.
 */

import { feedLine, notBlocked, type BlockedFlag } from "./blocked.ts";
import type { JobOwner, JobRecord, WatchStatus } from "./jobs.ts";
import { DEFAULT_TTL_MS, compileNotifyOn, notifyOnText } from "./policy.ts";

export const REGISTRY_VERSION = 1;
/** The file name, beside the logs: `<agent dir>/pi-monitor/jobs.json`. */
export const REGISTRY_FILE_NAME = "jobs.json";
/** A terminal job stays recorded (and its logs on disk) this long after it ended; then both go (spec R3). */
export const PRUNE_AFTER_MS = 24 * 60 * 60_000;

export interface RegistryFile {
	version: typeof REGISTRY_VERSION;
	/** When a runtime last shut down (watches detached, file saved); null until the first one. */
	lastShutdownAt: number | null;
	/** The next `mon-N` number a session may hand out (a persisted machine-wide counter: ids are not reused while records exist). */
	nextId: number;
	jobs: JobRecord[];
}

export function emptyRegistry(): RegistryFile {
	return { version: REGISTRY_VERSION, lastShutdownAt: null, nextId: 1, jobs: [] };
}

/** What a job record looks like once serialised: the same, with `policy.notifyOn` as its text (`notifyOnText`). */
interface StoredJob extends Omit<JobRecord, "policy"> {
	policy: Omit<JobRecord["policy"], "notifyOn"> & { notifyOn?: string };
}

function toStored(job: JobRecord): StoredJob {
	const { policy, ...rest } = job;
	const { notifyOn, ...quiet } = policy;
	return { ...rest, policy: { ...quiet, notifyOn: notifyOn ? notifyOnText(notifyOn) : undefined } };
}

function toRecord(stored: StoredJob): JobRecord {
	const { policy, owner: storedOwner, ...rest } = stored;
	const { notifyOn, ...quiet } = policy;
	const owner = ownerOrNone(storedOwner);
	return { ...rest, policy: { ...quiet, notifyOn: compileOrNone(notifyOn) }, blocked: rest.blocked ?? notBlocked(), ...(owner ? { owner } : {}) }; // no `owner` key for a record without one: the in-memory shape of a file from before NUT-186
}

/** The stored owner as data: kept when it names a session (`sessionId` a non-empty string), its `paneId` only when it is a string; anything else reads as no owner (a record nobody is told about). */
function ownerOrNone(value: unknown): JobOwner | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const owner = value as Record<string, unknown>;
	if (typeof owner.sessionId !== "string" || owner.sessionId === "") return undefined;
	return typeof owner.paneId === "string" ? { sessionId: owner.sessionId, paneId: owner.paneId } : { sessionId: owner.sessionId };
}

function compileOrNone(pattern: string | undefined): RegExp | undefined {
	if (pattern === undefined) return undefined;
	try {
		return compileNotifyOn(pattern);
	} catch {
		return undefined; // a pattern that no longer compiles is no filter
	}
}

/** The registry as JSON text (what the store writes atomically). */
export function serialise(file: RegistryFile): string {
	const { version, lastShutdownAt, nextId, jobs } = file;
	return JSON.stringify({ version, lastShutdownAt, nextId, jobs: jobs.map(toStored) });
}

/**
 * The registry text back into data; undefined when it is not a registry of
 * this version (missing, truncated, corrupt, a future version) — the caller
 * then starts with an empty one and never crashes the session (spec edge
 * case). Malformed job entries are dropped, well-formed ones beside them kept.
 */
export function parse(text: string): RegistryFile | undefined {
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		return undefined;
	}
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
	const data = raw as Record<string, unknown>;
	if (data.version !== REGISTRY_VERSION || !Array.isArray(data.jobs)) return undefined;
	const jobs = data.jobs.filter(isStoredJobLike).map((job) => toRecord(job as StoredJob));
	return {
		version: REGISTRY_VERSION,
		lastShutdownAt: typeof data.lastShutdownAt === "number" && Number.isFinite(data.lastShutdownAt) ? data.lastShutdownAt : null,
		nextId: typeof data.nextId === "number" && Number.isFinite(data.nextId) && data.nextId >= 1 ? Math.floor(data.nextId) : 1,
		jobs,
	};
}

function isStoredJobLike(value: unknown): value is StoredJob {
	if (typeof value !== "object" || value === null) return false;
	const job = value as Record<string, unknown>;
	return (
		typeof job.id === "string" &&
		typeof job.description === "string" &&
		typeof job.command === "string" &&
		typeof job.pid === "number" &&
		typeof job.pgid === "number" &&
		typeof job.startedAt === "number" &&
		(job.state === "running" || job.state === "exited" || job.state === "killed") &&
		typeof job.policy === "object" &&
		job.policy !== null &&
		typeof (job.policy as Record<string, unknown>).timeoutMs === "number" &&
		typeof (job.logs as Record<string, unknown> | undefined)?.stdout === "string"
	);
}

/**
 * Two registries into one, record by record: an id present on both sides
 * takes the record with the higher `updatedAt` (a tie keeps `memory`, the one
 * being saved) — with one precedence: a job's state is final, so a terminal
 * record never loses to a `running` one of the same id (a session that still
 * holds the job as running only touches its watch or policy: that is no news
 * about the job), and `killed` never loses to `exited` (a kill is a decision
 * someone made and saved; an `exited(unknown)` is what a second session's
 * observer concludes when it sees the process go — the kill keeps the
 * other's `exit` if it has none). An id on one side only is kept. `nextId`
 * and `lastShutdownAt` are the maxima. Order: memory's, then the disk-only.
 */
/** A job's state only moves forward: a terminal record beats a running one whatever the stamps, a kill beats an exit. */
const STATE_ORDER: Record<JobRecord["state"], number> = { running: 0, exited: 1, killed: 2 };

export function merge(onDisk: RegistryFile, memory: RegistryFile): RegistryFile {
	const merged = new Map<string, JobRecord>();
	for (const job of memory.jobs) merged.set(job.id, job);
	for (const job of onDisk.jobs) {
		const mine = merged.get(job.id);
		if (mine === undefined) {
			merged.set(job.id, job);
			continue;
		}
		const order = STATE_ORDER[job.state] - STATE_ORDER[mine.state];
		if (order > 0) merged.set(job.id, job.state === "killed" && mine.exit !== undefined && job.exit === undefined ? { ...job, exit: mine.exit } : job);
		else if (order < 0) continue;
		else if ((job.updatedAt ?? 0) > (mine.updatedAt ?? 0)) merged.set(job.id, job);
	}
	return {
		version: REGISTRY_VERSION,
		lastShutdownAt: Math.max(onDisk.lastShutdownAt ?? 0, memory.lastShutdownAt ?? 0) || null,
		nextId: Math.max(onDisk.nextId ?? 1, memory.nextId ?? 1),
		jobs: [...merged.values()],
	};
}

/** When the job's TTL is over: `startedAt + ttlMs` (the default TTL for a record without one). */
export function expiresAt(job: Pick<JobRecord, "startedAt" | "ttlMs">): number {
	return job.startedAt + (job.ttlMs ?? DEFAULT_TTL_MS);
}

/** A running job whose TTL is over at `now`. A terminal job has nothing to expire. */
export function isPastTtl(job: Pick<JobRecord, "state">, now: number): boolean {
	return job.state === "running" && now >= expiresAt(job as JobRecord);
}

/** Terminal jobs that ended more than `PRUNE_AFTER_MS` before `now`: removed from the registry, logs deleted. */
export function prunable(jobs: readonly JobRecord[], now: number, maxAge = PRUNE_AFTER_MS): JobRecord[] {
	return jobs.filter((job) => job.state !== "running" && job.endedAt !== undefined && now - job.endedAt > maxAge);
}

/** What the blocked replay of a session start needs: the last lines of a job's logs, stdout first. */
export interface ReplayedLines {
	stdout: string[];
	stderr: string[];
}

/** Lines of the replay feed: the last `max` non-blank lines of a log's content. */
export function replayLines(text: string, max = 200): string[] {
	return text.split("\n").filter((line) => line.trim()).slice(-max);
}

/**
 * The blocked flag of a job as its logs tell it at a session start (spec
 * R3): its last lines are fed to a fresh flag in file order — stdout, then
 * stderr — with the same detector as the live path (`./blocked.ts`): a
 * marker with no later line leaves the flag up. Blank lines are not output.
 */
export function replayBlocked(lines: ReplayedLines): BlockedFlag {
	const flag = notBlocked();
	for (const line of [...lines.stdout, ...lines.stderr]) feedLine(flag, line);
	return flag;
}

/** Whether the watch of a loaded record must read `detached`: a watch cannot survive the runtime that had it. */
export function detachedWatch(watch: WatchStatus): WatchStatus {
	return watch.status === "attached" ? { status: "ended", reason: "detached" } : watch;
}
