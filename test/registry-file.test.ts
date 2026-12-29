import assert from "node:assert/strict";
import test from "node:test";

import { notBlocked } from "../src/blocked.ts";
import type { JobRecord } from "../src/jobs.ts";
import { formatDetachedJobs } from "../src/notice.ts";
import { logPaths } from "../src/paths.ts";
import { DEFAULT_TTL_MS, resolveWatchPolicy } from "../src/policy.ts";
import { expiresAt, isPastTtl, merge, parse, prunable, REGISTRY_VERSION, serialise, type RegistryFile } from "../src/registry-file.ts";

/**
 * The registry file (pure): the jobs of the in-memory registry as versioned
 * JSON text, parsed back, and merged record by record — the last writer of a
 * record wins, a job another session added is never lost.
 */

const T0 = 1_700_000_000_000;

function record(id: string, overrides: Partial<JobRecord> = {}): JobRecord {
	return {
		id,
		description: `job ${id}`,
		command: "sleep 30",
		cwd: "/tmp",
		pid: 100,
		pgid: 100,
		startedAt: T0,
		state: "running",
		exit: undefined,
		endedAt: undefined,
		logs: logPaths("/logs", id),
		policy: resolveWatchPolicy({}),
		blocked: notBlocked(),
		watch: { status: "attached" },
		ttlMs: DEFAULT_TTL_MS,
		updatedAt: T0,
		...overrides,
	};
}

const empty = (): RegistryFile => ({ version: REGISTRY_VERSION, lastShutdownAt: null, nextId: 1, jobs: [] });

test("AC (a) pure: serialise → parse round-trips the registry — the RegExp policy as its source, recompiled on load", () => {
	const file: RegistryFile = {
		version: REGISTRY_VERSION,
		lastShutdownAt: T0 + 5_000,
		shutdowns: {},
		nextId: 3,
		jobs: [
			record("mon-1", { policy: resolveWatchPolicy({ notifyOn: "^ERR", persistent: true, stallMs: 2000 }), blocked: { blocked: true, question: "Q?" } }),
			record("mon-2", { state: "killed", killReason: "ttl", exit: { code: null, signal: "SIGTERM" }, endedAt: T0 + 60_000, updatedAt: T0 + 60_000, watch: { status: "ended", reason: "detached" } }),
		],
	};
	const text = serialise(file);
	const stored = JSON.parse(text) as { version: number; jobs: { policy: { notifyOn?: string } }[] };
	assert.equal(stored.version, 1);
	assert.equal(stored.jobs[0].policy.notifyOn, "^ERR", "the RegExp travels as its source (JSON has no RegExp)");
	assert.equal(stored.jobs[1].policy.notifyOn, undefined);
	const back = parse(text)!;
	const { notifyOn: source, ...expectedPolicy } = file.jobs[0].policy;
	const { notifyOn: recompiled, ...actualPolicy } = back.jobs[0].policy;
	assert.equal(recompiled instanceof RegExp, true);
	assert.equal(recompiled!.source, source!.source, "the RegExp is back from its source");
	assert.equal(recompiled!.flags, "", "no flags");
	assert.equal(recompiled!.test("ERR here"), true);
	assert.deepEqual(actualPolicy, expectedPolicy);
	const rest = (job: JobRecord) => {
		const copy = { ...job } as Partial<JobRecord>;
		delete copy.policy;
		return JSON.parse(JSON.stringify(copy));
	};
	assert.deepEqual(rest(back.jobs[0]), rest(file.jobs[0]), "every other field survives (undefined ones dropped by JSON)");
	assert.deepEqual(rest(back.jobs[1]), rest(file.jobs[1]), "the killed(ttl) record with its detached watch survives as is");
	assert.deepEqual({ ...back.jobs[1].policy, notifyOn: undefined }, file.jobs[1].policy);
	assert.deepEqual({ ...back, jobs: [] }, { ...file, jobs: [] });
});

test("#16: a flagged pattern survives the round trip — stored as /tick/i, its source alone when it has no flags (as before), parsed back with its flags", () => {
	const file = empty();
	file.jobs = [
		record("mon-1", { policy: resolveWatchPolicy({ notifyOn: "/tick/i", persistent: true }) }),
		record("mon-2", { policy: resolveWatchPolicy({ notifyOn: "tick" }) }),
		record("mon-3"),
	];
	const stored = JSON.parse(serialise(file)) as { jobs: { policy: { notifyOn?: string } }[] };
	assert.equal(stored.jobs[0].policy.notifyOn, "/tick/i", "the flags travel with the source");
	assert.equal(stored.jobs[1].policy.notifyOn, "tick", "no flags → the bare source, byte-identical to what main writes");
	assert.equal(stored.jobs[2].policy.notifyOn, undefined);
	const back = parse(serialise(file))!;
	assert.equal(back.jobs[0].policy.notifyOn?.source, "tick", "the literal form is parsed back by the same grammar");
	assert.equal(back.jobs[0].policy.notifyOn?.flags, "i");
	assert.equal(back.jobs[0].policy.notifyOn?.test("TICK 1"), true);
	assert.equal(back.jobs[1].policy.notifyOn?.source, "tick");
	assert.equal(back.jobs[1].policy.notifyOn?.flags, "");
	assert.equal(back.jobs[2].policy.notifyOn, undefined);
});

test("#16: a registry text a flag-carrying pattern was written into reloads with its flags; a stored pattern that does not compile is still no filter, never a crash", () => {
	const base = JSON.parse(serialise({ ...empty(), jobs: [record("mon-1")] })) as { jobs: Record<string, unknown>[] };
	const withFlags = JSON.stringify({ ...empty(), jobs: [{ ...base.jobs[0], policy: { timeoutMs: 0, persistent: true, notifyOn: "/tick/i", untilExit: false, stallMs: 0 } }] });
	const reloaded = parse(withFlags)!.jobs[0].policy.notifyOn;
	assert.equal(reloaded?.source, "tick");
	assert.equal(reloaded?.flags, "i");
	const withGarbage = JSON.stringify({ ...empty(), jobs: [{ ...base.jobs[0], policy: { timeoutMs: 0, persistent: true, notifyOn: "/(/", untilExit: false, stallMs: 0 } }] });
	assert.equal(parse(withGarbage)!.jobs[0].policy.notifyOn, undefined, "a pattern that no longer compiles is no filter");
});

test("AC (c) pure: a corrupt registry file parses to undefined (an empty registry) — garbage, truncated JSON, a wrong version, a non-object", () => {
	for (const text of ["", "{not json", '{"version":1,"jobs":[{"id":"mon-1"', '{"version":2,"lastShutdownAt":null,"nextId":1,"jobs":[]}', "[]", "null", '{"version":1}']) {
		assert.equal(parse(text), undefined, text);
	}
});

test("registry file: malformed job entries are dropped, well-formed ones beside them are kept (a damaged file never crashes the session)", () => {
	const good = record("mon-2");
	const text = JSON.stringify({ version: 1, lastShutdownAt: null, nextId: 1, jobs: [{ id: "mon-1", state: "bogus" }, good, { nope: true }] });
	const back = parse(text)!;
	assert.deepEqual(back.jobs.map((job) => job.id), ["mon-2"]);
});

test("AC (i) pure: merge by id — the record with the higher updatedAt wins; a job only on one side is kept; nextId and lastShutdownAt are the maxima", () => {
	const onDisk = { ...empty(), lastShutdownAt: T0 + 100, nextId: 5, jobs: [record("mon-1", { updatedAt: T0 + 10, description: "disk newer" }), record("mon-2", { state: "exited", exit: { code: 0, signal: null }, endedAt: T0 + 50, updatedAt: T0 + 50 }), record("mon-3", { updatedAt: T0 })] };
	const memory: RegistryFile = { ...empty(), lastShutdownAt: null, nextId: 2, jobs: [record("mon-1", { updatedAt: T0 + 5, description: "memory older" }), record("mon-3", { updatedAt: T0 + 7, state: "killed", killReason: "stopped", endedAt: T0 + 7 }), record("mon-4")] };
	const merged = merge(onDisk, memory);
	assert.deepEqual(merged.jobs.map((job) => job.id).sort(), ["mon-1", "mon-2", "mon-3", "mon-4"]);
	assert.equal(merged.jobs.find((job) => job.id === "mon-1")!.description, "disk newer", "the disk's newer record wins");
	assert.equal(merged.jobs.find((job) => job.id === "mon-3")!.state, "killed", "the memory's newer record wins");
	assert.equal(merged.jobs.find((job) => job.id === "mon-2")!.state, "exited", "a job only on disk is never lost");
	assert.equal(merged.jobs.find((job) => job.id === "mon-4")!.state, "running", "a job only in memory is never lost");
	assert.equal(merged.nextId, 5);
	assert.equal(merged.lastShutdownAt, T0 + 100);
	// Equal stamps: the one being saved (memory) is the reference.
	const tie = merge({ ...empty(), jobs: [record("mon-1", { updatedAt: T0, description: "disk" })] }, { ...empty(), jobs: [record("mon-1", { updatedAt: T0, description: "memory" })] });
	assert.equal(tie.jobs[0].description, "memory");
});

test("NUT-186: shutdown times are per session — a file without `shutdowns` (from before the change) reads as none; a non-object or non-numeric entry is dropped; merge keeps each session's later shutdown from either side, drops a session that owns no record (nothing is left to announce to it), and `lastShutdownAt` stays the latest shutdown of any session", () => {
	assert.deepEqual(parse(JSON.stringify({ version: 1, lastShutdownAt: T0, nextId: 1, jobs: [] }))!.shutdowns, {}, "no `shutdowns` key: none");
	assert.deepEqual(parse(JSON.stringify({ version: 1, lastShutdownAt: null, nextId: 1, shutdowns: "nope", jobs: [] }))!.shutdowns, {}, "not an object: none");
	assert.deepEqual(parse(JSON.stringify({ version: 1, lastShutdownAt: null, nextId: 1, shutdowns: { a: T0, b: "yesterday", c: null, d: T0 + 5 }, jobs: [] }))!.shutdowns, { a: T0, d: T0 + 5 }, "only the finite numbers");
	const onDisk = { ...empty(), lastShutdownAt: T0 + 100, shutdowns: { "sess-a": T0 + 100, "sess-gone": T0 + 50 }, jobs: [record("mon-1", { owner: { sessionId: "sess-a" } }), record("mon-3", { owner: { sessionId: "sess-c" } })] };
	const memory = { ...empty(), lastShutdownAt: T0 + 80, shutdowns: { "sess-a": T0 + 80, "sess-b": T0 + 30 }, jobs: [record("mon-2", { owner: { sessionId: "sess-b" } })] };
	const merged = merge(onDisk, memory);
	assert.deepEqual(merged.shutdowns, { "sess-a": T0 + 100, "sess-b": T0 + 30 }, "a: the later of its two shutdowns (the disk's); b: memory's; sess-gone: owns no record, dropped; c: never shut down, nothing written");
	assert.equal(merged.lastShutdownAt, T0 + 100, "the latest shutdown of any session, as before");
	const back = parse(serialise(merged))!;
	assert.deepEqual(back.shutdowns, { "sess-a": T0 + 100, "sess-b": T0 + 30 }, "and it survives the round trip");
});

test("NUT-186: a record's `owner` travels through the file — { sessionId, paneId } as written, absent when the record has none (a file from before the change); an owner that is not an object with a string sessionId is dropped on load, a non-string paneId with it", () => {
	const withPane = record("mon-1", { owner: { sessionId: "sess-a", paneId: "w1:p1" } });
	const bare = record("mon-2", { owner: { sessionId: "sess-b" } });
	const none = record("mon-3");
	const back = parse(serialise({ ...empty(), jobs: [withPane, bare, none] }))!;
	assert.deepEqual(back.jobs[0].owner, { sessionId: "sess-a", paneId: "w1:p1" }, "the key and the label both survive the round trip");
	assert.deepEqual(back.jobs[1].owner, { sessionId: "sess-b" }, "a session outside herdr has no pane");
	assert.equal("owner" in back.jobs[2], false, "no owner field is invented for a record without one");
	const text = JSON.stringify({ version: 1, lastShutdownAt: null, nextId: 4, jobs: [
		{ ...record("mon-1"), owner: "sess-a" },
		{ ...record("mon-2"), owner: {} },
		{ ...record("mon-3"), owner: { sessionId: "sess-c", paneId: 7 } },
		{ ...record("mon-4"), owner: { sessionId: "" } },
	] });
	const damaged = parse(text)!;
	assert.deepEqual(damaged.jobs.map((job) => job.owner), [undefined, undefined, { sessionId: "sess-c" }, undefined], "a malformed owner reads as none; a malformed paneId is dropped, its sessionId kept");
});

test("AC (f) pure: expiresAt is startedAt + ttlMs (the default 24 h when a record has none); isPastTtl at the expiry instant; prunable = terminal and ended more than 24 h ago", () => {
	const job = record("mon-1", { ttlMs: 60_000 });
	assert.equal(expiresAt(job), T0 + 60_000);
	assert.equal(isPastTtl(job, T0 + 59_999), false);
	assert.equal(isPastTtl(job, T0 + 60_000), true);
	assert.equal(expiresAt(record("mon-2", { ttlMs: undefined })), T0 + DEFAULT_TTL_MS, "a record without a ttl (older file) expires after the default");
	assert.equal(isPastTtl(record("mon-3", { state: "killed" }), T0 + DEFAULT_TTL_MS + 1), false, "a terminal job has no TTL to expire");
	const ended = record("mon-4", { state: "exited", exit: { code: 0, signal: null }, endedAt: T0 });
	const day = 24 * 3_600_000;
	assert.deepEqual(prunable([ended, record("mon-5")], T0 + day + 1).map((job) => job.id), ["mon-4"]);
	assert.deepEqual(prunable([ended], T0 + day), [], "exactly 24 h is not older than 24 h");
});

test("detached-jobs notice: lists the jobs still running (elapsed, time to expiry, the monitor_attach hint) and the ones ended since the shutdown (exit, log hint); nothing to list → undefined", () => {
	const running = record("mon-1", { description: "smoke", ttlMs: 3_600_000 });
	const ended = record("mon-2", { description: "build", state: "exited", exit: { code: 3, signal: null }, endedAt: T0 + 4_000, watch: { status: "ended", reason: "detached" } });
	const unknown = record("mon-3", { description: "orphan", state: "exited", exit: { code: null, signal: null }, endedAt: T0 + 9_000 });
	const text = formatDetachedJobs([running], [ended, unknown], T0 + 12_000)!;
	const lines = text.split("\n");
	assert.equal(lines[0], "[pi-monitor] 1 job from an earlier run of this session is still running, unwatched; 2 jobs ended since the last shutdown.");
	assert.equal(lines[1], "Still running (not watched again — their logs keep growing):");
	assert.equal(lines[2], "- mon-1 smoke — running 12s, expires in 59m 48s · monitor_attach({\"taskId\": \"mon-1\"}) to watch it again, monitor_stop to end it");
	assert.equal(lines[3], "Ended since the last shutdown:");
	assert.match(lines[4], /^- mon-2 build — exit 3 after 4s · logs: \/logs\/mon-2\.stdout\.log \(stderr: \/logs\/mon-2\.stderr\.log\); monitor_attach\("mon-2"\) for its last lines$/);
	assert.match(lines[5], /^- mon-3 orphan — exit unknown after 9s · logs: /);
	assert.equal(formatDetachedJobs([], [], T0), undefined, "nothing to list → no notice");
	assert.match(formatDetachedJobs([running], [], T0)!, /^- mon-1 smoke — running 0s/m);
	assert.doesNotMatch(formatDetachedJobs([], [ended], T0)!, /Still running/);
});

test("merge: a job's state is final — a terminal record never loses to a running one whatever the stamps (a stale session's watch/policy touch), killed never loses to exited (the exit is kept), and a kill from memory beats an exit on disk", () => {
	const killed = record("mon-1", { state: "killed", killReason: "stopped", endedAt: T0 + 1, updatedAt: T0 + 1, watch: { status: "ended", reason: "stopped" } });
	const runningLater = record("mon-1", { updatedAt: T0 + 5, watch: { status: "ended", reason: "exit" } }); // the owner's watchEnded after the other session's stop
	let merged = merge({ ...empty(), jobs: [killed] }, { ...empty(), jobs: [runningLater] });
	assert.equal(merged.jobs[0].state, "killed", "running (even newer) never overwrites a kill");
	assert.equal(merged.jobs[0].killReason, "stopped");
	const exited = record("mon-1", { state: "exited", exit: { code: null, signal: "SIGTERM" }, endedAt: T0 + 2, updatedAt: T0 + 2 });
	merged = merge({ ...empty(), jobs: [killed] }, { ...empty(), jobs: [exited] });
	assert.equal(merged.jobs[0].state, "killed", "exited (even newer) never overwrites a kill");
	assert.deepEqual(merged.jobs[0].exit, { code: null, signal: "SIGTERM" }, "the kill keeps the exit it had none of");
	merged = merge({ ...empty(), jobs: [{ ...killed, exit: { code: null, signal: null } }] }, { ...empty(), jobs: [exited] });
	assert.deepEqual(merged.jobs[0].exit, { code: null, signal: null }, "a kill that has an exit keeps it");
	merged = merge({ ...empty(), jobs: [exited] }, { ...empty(), jobs: [runningLater] });
	assert.equal(merged.jobs[0].state, "exited", "running never overwrites an exit");
	merged = merge({ ...empty(), jobs: [exited] }, { ...empty(), jobs: [killed] });
	assert.equal(merged.jobs[0].state, "killed", "and the other way round: memory's kill beats the disk's exit");
	merged = merge({ ...empty(), jobs: [record("mon-1", { updatedAt: T0 + 9 })] }, { ...empty(), jobs: [killed] });
	assert.equal(merged.jobs[0].state, "killed", "memory's kill beats a newer running record on disk");
});
