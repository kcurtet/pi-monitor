import assert from "node:assert/strict";
import { appendFileSync, chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { after } from "node:test";

import { formatFooter } from "../src/footer.ts";
import { groupAlive } from "../src/job.ts";
import { logPaths } from "../src/paths.ts";
import { parse, REGISTRY_FILE_NAME } from "../src/registry-file.ts";
import type { MonitorRuntimeOptions } from "../src/runtime.ts";
import { harness as baseHarness, sleep, teardown, waitFor, type Harness } from "./helpers.ts";

/**
 * Durable jobs (ticket #8, spec R3): the registry file beside the logs,
 * `session_shutdown` that detaches instead of killing, the reconcile at
 * `session_start`, the TTL, pruning, two sessions sharing the file. Real
 * processes; two "sessions" are two runtimes over the same log directory.
 * The TTL timer is captured through the runtime's `setTimer` seam (no real
 * 60 s waits), the clock through `now`.
 *
 * Who is told at a session start is the owner (NUT-186): every runtime here
 * belongs to one pi session (`SESS`), so `second(h)` is that session started
 * again — a reload, a restart — and hears about its own jobs; a test about
 * *another* pi session gives its second runtime `other`.
 */
const SESS = "sess-reloaded";
const other = { owner: () => ({ sessionId: "sess-other" }) };
const harness = (overrides: Partial<MonitorRuntimeOptions> = {}): Harness => baseHarness({ owner: () => ({ sessionId: SESS }), ...overrides });
after(teardown);

const registryPath = (h: Harness) => join(h.dir, REGISTRY_FILE_NAME);
const readRegistry = (h: Harness) => parse(readFileSync(registryPath(h), "utf8"));
/** A second "session" over the same registry directory; its `dir` is the shared one (the harness's own fresh temp dir is only removed at teardown). */
const second = (h: Harness, overrides: Partial<MonitorRuntimeOptions> = {}): Harness => ({ ...harness({ logDirectory: h.dir, ...overrides }), dir: h.dir });

/** The TTL timer seam: the runtime's timers, armed by the test on demand. */
function timerCapture() {
	const timers: { fn: () => void; ms: number }[] = [];
	return { timers, setTimer: (fn: () => void, ms: number) => (timers.push({ fn, ms }), () => {}) };
}

test("AC (a): shutdown + session_start (reload) — the job keeps running, its watch ended detached, the registry lists it running, the detached-jobs notice names it and nothing is watched again", { timeout: 20_000 }, async () => {
	const h1 = harness();
	h1.start("sleep 30", { description: "smoke", persistent: true });
	const pgid = h1.rt.jobs.get("mon-1")!.pgid;
	h1.rt.shutdown();
	await sleep(50);
	assert.equal(groupAlive(pgid), true, "session_shutdown never kills: the job outlives the session");
	const onDisk = readRegistry(h1)!;
	assert.equal(onDisk.jobs[0].state, "running");
	assert.deepEqual(onDisk.jobs[0].watch, { status: "ended", reason: "detached" }, "the watch ended detached on disk");
	assert.equal(typeof onDisk.lastShutdownAt, "number", "the registry records the last shutdown");
	assert.equal(onDisk.jobs[0].ttlMs, 86_400_000, "the default TTL is 24 h");
	assert.equal(h1.rt.watches.size, 0);

	const h2 = second(h1);
	const notice = h2.rt.reconcile()!;
	assert.match(notice.text, /^\[pi-monitor\] 1 job from an earlier run of this session is still running, unwatched; 0 jobs ended since the last shutdown\.\nStill running/);
	assert.match(notice.text, /- mon-1 smoke — running \d+s, expires in (23h 59m|24h 00m) · monitor_attach\(\{"taskId": "mon-1"\}\) to watch it again, monitor_stop to end it$/m);
	assert.deepEqual(notice.details.running.map((job: { taskId: string }) => job.taskId), ["mon-1"]);
	assert.equal(h2.rt.watches.size, 0, "a reconciled job is not re-watched");
	assert.equal(h2.rt.attach({ taskId: "mon-1" }).details.attached, true, "but it can be attached by hand (the notice's hint works on a job this runtime did not start)");
	h2.rt.stop({ taskId: "mon-1" });
	await waitFor(() => (groupAlive(pgid) ? undefined : true), "the group to be gone after monitor_stop from the second session", 6_000);
	await h2.stopAll();
});

test("AC (b): a registry entry running whose process is dead → exited(unknown) at session start, its logs still there, the notice names it", { timeout: 20_000 }, async () => {
	const h1 = harness();
	h1.start("echo done; sleep 0.4", { description: "crashed", persistent: true });
	const pgid = h1.rt.jobs.get("mon-1")!.pgid;
	h1.rt.shutdown(); // pi "crashes" before the exit is observed: the record stays running on disk
	await waitFor(() => (groupAlive(pgid) ? undefined : true), "the job to die on its own", 6_000);
	assert.equal(readRegistry(h1)!.jobs[0].state, "running");
	const h2 = second(h1);
	const notice = h2.rt.reconcile()!;
	const job = h2.rt.jobs.get("mon-1")!;
	assert.equal(job.state, "exited");
	assert.deepEqual(job.exit, { code: null, signal: null });
	assert.match(h2.rt.list().text, /^- mon-1 \[bash\] crashed — exit unknown after \d+s, watch ended\(detached\)$/);
	assert.equal(existsSync(job.logs.stdout), true, "the logs are kept");
	assert.match(readFileSync(job.logs.stdout, "utf8"), /done/);
	assert.match(notice.text, /^- mon-1 crashed — exit unknown after \d+s · logs: .*mon-1\.stdout\.log \(stderr: .*mon-1\.stderr\.log\); monitor_attach\("mon-1"\) for its last lines$/m);
	assert.doesNotMatch(notice.text, /Still running/);
});

test("AC (c): a corrupt registry file → the session starts with an empty registry and does not crash; the next save writes a valid one", { timeout: 20_000 }, async () => {
	const h = harness();
	writeFileSync(registryPath(h), "{ this is not json");
	const h2 = second(h);
	assert.equal(h2.rt.reconcile(), undefined, "nothing to list from an empty registry");
	assert.equal(h2.rt.list().text, "No running monitors.");
	assert.equal(existsSync(join(h.dir, "jobs.json.corrupt")), true, "the damaged file is kept aside for inspection");
	h2.start("echo ok", { persistent: true });
	await waitFor(() => (h2.finals().length === 1 ? true : undefined), "the exit notice");
	assert.equal(readRegistry(h2)!.jobs[0].state, "exited");
	await h2.stopAll();
});

test("AC (d): a job that finished while pi was down → monitor_attach answers with the exit and the last lines, and creates no watch", { timeout: 20_000 }, async () => {
	const h1 = harness();
	h1.start("echo done; echo err >&2", { description: "finished", persistent: true });
	const pgid = h1.rt.jobs.get("mon-1")!.pgid;
	h1.rt.shutdown();
	await waitFor(() => (groupAlive(pgid) ? undefined : true), "the job to finish while pi is down", 6_000);
	await sleep(100);
	const h2 = second(h1);
	const notice = h2.rt.reconcile()!;
	assert.match(notice.text, /^- mon-1 finished — exit unknown after \d+s/m);
	const attach = h2.rt.attach({ taskId: "mon-1" });
	assert.equal(attach.details.attached, false);
	assert.match(attach.text, /^Job mon-1 \(finished\) already ended: exit unknown after \d+s\. No watch was created\.\nLast lines of .*mon-1\.stdout\.log:\ndone\nLast lines of .*mon-1\.stderr\.log \(tagged \[stderr\]\):\n\[stderr\] err$/);
	assert.equal(h2.rt.watches.size, 0);
	assert.equal(h2.notices.length, 0, "no notice comes from an ended job");
});

test("AC (e): a running job with ttl_ms 60000 → at 60 s it is killed (no survivors) and recorded killed(ttl)", { timeout: 20_000 }, async () => {
	const { timers, setTimer } = timerCapture();
	const h = harness({ setTimer });
	h.start("sleep 30 & sleep 30", { persistent: true, ttl_ms: 60_000, description: "ttl" });
	const pgid = h.rt.jobs.get("mon-1")!.pgid;
	assert.equal(timers.length, 1, "one TTL timer per job");
	assert.ok(timers[0].ms > 59_000 && timers[0].ms <= 60_000, `armed for the job's TTL (the time left from now: ${timers[0].ms} ms)`);
	assert.equal(groupAlive(pgid), true);
	timers[0].fn(); // 60 s pass
	await waitFor(() => (groupAlive(pgid) ? undefined : true), "the group to be gone", 6_000);
	const job = h.rt.jobs.get("mon-1")!;
	assert.equal(job.state, "killed");
	assert.equal(job.killReason, "ttl");
	assert.match(h.rt.list().text, /^- mon-1 \[bash\] ttl — killed\(ttl\) after \d+s, watch ended\(killed\(ttl\)\)$/);
	const final = h.finals().at(-1)!;
	assert.equal(final.reason, "killed(ttl)", "the watch hears why the job died");
	assert.match(final.text, /Watch ended \(killed\(ttl\)\) after \d+s\./);
	assert.equal(readRegistry(h)!.jobs[0].killReason, "ttl", "recorded on disk");
	assert.equal(formatFooter(h.rt.footerJobs().jobs, Date.now())!.text, "monitor 0 running · mon-1 ttl killed");
});

test("AC (f): a job whose TTL expired while pi was down → killed at reconcile and recorded killed(ttl)", { timeout: 20_000 }, async () => {
	const h1 = harness();
	h1.start("sleep 30", { persistent: true, ttl_ms: 60_000 });
	const pgid = h1.rt.jobs.get("mon-1")!.pgid;
	h1.rt.shutdown();
	const h2 = second(h1, { now: () => Date.now() + 2 * 3_600_000 }); // two hours later
	h2.rt.reconcile();
	await waitFor(() => (groupAlive(pgid) ? undefined : true), "the group to be gone", 6_000);
	const job = h2.rt.jobs.get("mon-1")!;
	assert.equal(job.state, "killed");
	assert.equal(job.killReason, "ttl");
	assert.match(h2.rt.list().text, /^- mon-1 \[bash\] desc — killed\(ttl\) after \d+s, watch ended\(detached\)$/);
});

test("AC (g): ttl_ms 3600000 with timeout_ms 7200000 → the deadline is clamped to 1 h; details carry the TTL and expiresAt; out of range is a tool error that starts nothing", { timeout: 20_000 }, async () => {
	const h = harness();
	const before = Date.now();
	const started = h.start("sleep 30", { timeout_ms: 7_200_000, ttl_ms: 3_600_000 });
	assert.equal(started.details.timeoutMs, 3_600_000, "the watch deadline is clamped to the job's TTL");
	assert.equal(started.details.ttlMs, 3_600_000);
	assert.ok(started.details.expiresAt! >= before + 3_600_000 && started.details.expiresAt! <= Date.now() + 3_600_000, "expiresAt = startedAt + ttlMs");
	assert.match(started.text, /The job itself is killed after 1h 00m \(its TTL, ttl_ms\)\./);
	const job = h.rt.jobs.get("mon-1")!;
	assert.equal(job.policy.timeoutMs, 3_600_000);
	assert.equal(job.ttlMs, 3_600_000);
	const persistent = h.start("sleep 30", { persistent: true, ttl_ms: 3_600_000 });
	assert.equal(persistent.details.timeoutMs, 0, "persistent keeps no watch deadline — the job TTL still applies");
	assert.throws(() => h.start("sleep 30", { ttl_ms: 1000 }), /ttl_ms must be between 60000 and 604800000 ms/);
	assert.throws(() => h.start("sleep 30", { ttl_ms: 8 * 86_400_000 }), /ttl_ms must be between/);
	assert.equal(h.rt.jobs.size, 2, "nothing started for a refused ttl_ms");
	assert.equal(h.rt.jobs.get("mon-3"), undefined, "no id consumed");
	await h.stopAll();
});

test("AC (h): a terminal job older than 24 h in the registry → pruned at session start: removed and its logs deleted; a younger one stays", { timeout: 20_000 }, async () => {
	const then = Date.now() - 25 * 3_600_000;
	const h1 = harness({ now: () => then });
	h1.start("echo old", { persistent: true, description: "old" });
	await waitFor(() => (h1.finals().length === 1 ? true : undefined), "the old job's exit");
	h1.rt.shutdown();
	const oldLogs = logPaths(h1.dir, "mon-1");
	assert.equal(existsSync(oldLogs.stdout), true);
	const h2 = second(h1);
	assert.equal(h2.rt.reconcile(), undefined, "a job that ended before the last shutdown is nothing to announce");
	assert.equal(h2.rt.jobs.size, 0, "pruned from the registry");
	assert.equal(existsSync(oldLogs.stdout), false, "its stdout log deleted");
	assert.equal(existsSync(oldLogs.stderr), false, "its stderr log deleted");
	assert.equal(readRegistry(h2)!.jobs.length, 0);
	assert.equal(h2.rt.list().text, "No running monitors.");
	assert.equal(h2.rt.attach({ taskId: "mon-1" }).details.attached, false);
});

test("AC (i): two pi sessions share the registry — one lists the other's running job, ids do not collide, and monitor_stop from either kills it", { timeout: 20_000 }, async () => {
	const h1 = harness();
	h1.start("sleep 30", { description: "from one", persistent: true });
	const pgid1 = h1.rt.jobs.get("mon-1")!.pgid;
	const h2 = second(h1, other);
	h2.rt.reconcile();
	// The listing ends with the note: it holds a running job this runtime has no handle for (session one's).
	assert.match(h2.rt.list().text, /^- mon-1 \[bash\] from one — running \d+s, watch ended\(detached\) · \[session sess-reloaded\]\nA job of another pi session [^\n]*checked when listed[^\n]*$/);
	const started2 = h2.start("sleep 30", { description: "from two", persistent: true });
	assert.equal(started2.details.taskId, "mon-2", "the second session's ids continue after the registry's");
	const pgid2 = h2.rt.jobs.get("mon-2")!.pgid;
	// The watch status is the last writer's: mon-1 is attached in session one, mon-2 in session two.
	assert.match(h1.rt.list().text, /^- mon-1 \[bash\] from one — running \d+s, watch attached\n- mon-2 \[bash\] from two — running \d+s, watch attached · \[session sess-other\]\nA job of another pi session [^\n]*checked when listed[^\n]*$/, "session one sees session two's job (reload + merge before listing), the other session's with its owner, then the note (mon-2 is not its own)");
	// One watch per job *per session*: the other session's agent can attach to a job this session watches (each agent gets its own notices).
	assert.equal(h1.rt.attach({ taskId: "mon-2" }).details.attached, true, "a job another session started is attachable from here");
	h2.rt.stop({ taskId: "mon-1" }); // from the session that did not start it
	await waitFor(() => (groupAlive(pgid1) ? undefined : true), "mon-1 gone", 6_000);
	assert.equal(readRegistry(h1)!.jobs.find((job) => job.id === "mon-1")!.killReason, "stopped");
	h1.rt.stop({ taskId: "mon-2" }); // and the other way round
	await waitFor(() => (groupAlive(pgid2) ? undefined : true), "mon-2 gone", 6_000);
	assert.match(h2.rt.list().text, /^- mon-2 \[bash\] from two — killed\(stopped\) after \d+s, watch ended\(stopped\)$/m);
	const kept = readRegistry(h1)!.jobs.map((job) => job.id).sort();
	assert.deepEqual(kept, ["mon-1", "mon-2"], "no job of either session is lost by the other's saves");
});

test("reconcile: the blocked marker is replayed from the last lines (a marker with no later line leaves the flag up); the footer keeps the running jobs of other sessions and drops the outcomes of earlier runtimes", { timeout: 20_000 }, async () => {
	const h1 = harness();
	h1.start("echo '::monitor-blocked:: Deploy?'; sleep 30", { description: "blocked", persistent: true });
	await waitFor(() => (h1.rt.jobs.get("mon-1")!.blocked.blocked ? true : undefined), "the live flag");
	h1.start("echo gone", { description: "ended in one", persistent: true }); // mon-2 ends before the shutdown
	await waitFor(() => (h1.rt.jobs.get("mon-2")!.state === "exited" ? true : undefined), "mon-2's exit");
	const h2 = second(h1);
	h1.rt.shutdown();
	// The record on disk says "not blocked" (what an older file, or a flag lowered after the last save, would hold):
	// only the logs know — the replay must raise it.
	const file = readRegistry(h1)!;
	assert.equal(file.jobs.find((job) => job.id === "mon-1")!.blocked.blocked, true, "the raise was persisted as it happened (ruling: a fact of the job)");
	file.jobs.find((job) => job.id === "mon-1")!.blocked = { blocked: false, question: undefined };
	writeFileSync(registryPath(h1), JSON.stringify(file));
	const notice = h2.rt.reconcile()!;
	assert.match(notice.text, /1 job from an earlier run of this session is still running, unwatched; 0 jobs ended since the last shutdown\./, "mon-2 ended before the shutdown: not announced");
	const job = h2.rt.jobs.get("mon-1")!;
	assert.equal(job.blocked.blocked, true, "replayed at session start");
	assert.equal(job.blocked.question, "Deploy?");
	assert.equal(h2.notices.length, 0, "no notice without a watch");
	const footer = formatFooter(h2.rt.footerJobs().jobs, Date.now())!;
	assert.match(footer.text, /⛔ mon-1 blocked \d+s/);
	assert.doesNotMatch(footer.text, /mon-2/, "an outcome of an earlier runtime is not this session's footer business (the job is still in monitor_list)");
	assert.match(h2.rt.list().text, /^- mon-1 \[bash\] blocked — running \d+s, blocked: Deploy\?, watch ended\(detached\)\n- mon-2 \[bash\] ended in one — exit 0 after \d+s, watch ended\(exit\)\nA job of another pi session [^\n]*checked when listed[^\n]*$/);
	await h2.stopAll();
});

test("registry merge on save: a job another session added while this one ran is not overwritten by this session's next save", { timeout: 20_000 }, async () => {
	const h1 = harness();
	h1.start("sleep 30", { description: "one", persistent: true });
	const h2 = second(h1, other);
	h2.start("sleep 30", { description: "two", persistent: true }); // saved to the shared file
	h1.rt.attach({ taskId: "mon-1" }); // h1 touches its own record and saves
	assert.deepEqual(readRegistry(h1)!.jobs.map((job) => job.id).sort(), ["mon-1", "mon-2"]);
	await h1.stopAll();
	await h2.stopAll();
});

test("a shut-down runtime is inert: the exit of a job that ends after the shutdown is not recorded or saved by it (the next session's reconcile does it)", { timeout: 20_000 }, async () => {
	const h1 = harness();
	h1.start("sleep 0.3", { description: "late", persistent: true });
	h1.rt.shutdown();
	await sleep(700);
	assert.equal(readRegistry(h1)!.jobs[0].state, "running", "still running on disk: the dead runtime did not write after its shutdown");
	const h2 = second(h1);
	assert.match(h2.rt.reconcile()!.text, /1 job from an earlier run of this session is still running|0 jobs from an earlier run of this session.*1 job ended since the last shutdown/);
	assert.equal(h2.rt.jobs.get("mon-1")!.state, "exited");
});

test("AC (j): README and glue — durability, the registry location, the TTL and ttl_ms are documented; the detached-jobs message is appended with triggerTurn false and the TTL parameter is in the schema", () => {
	const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
	for (const pattern of [/## What happens across restarts/, /jobs\.json/, /lastShutdownAt/, /without starting a turn/, /killed\(ttl\)/, /ttl_ms/, /1 min – 7 days/, /exit unknown/, /jobs\.json\.corrupt/, /not\*\* an immortal job/, /no live synchronisation/, /monitor_attach\(\{"taskId": "mon-N"\}\)/]) {
		assert.match(readme, pattern, `README mentions ${pattern}`);
	}
	assert.doesNotMatch(readme, /durable-registry ticket/, "no forward reference to this ticket is left");
	assert.doesNotMatch(readme, /does not outlive the session/, "the orphan outlives the session since this ticket");
	const glue = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
	assert.match(glue, /pi\.sendMessage\(\{ customType: "monitor-detached",[^\n]*\}, \{ triggerTurn: false \}\);/, "the detached-jobs message is appended (triggerTurn false: idle → at once without a turn, busy → after the running turn, never steered)");
	const start = glue.slice(glue.indexOf('pi.on("session_start"'), glue.indexOf('pi.on("session_shutdown"'));
	assert.doesNotMatch(start, /triggerTurn: true/, "session_start triggers no turn");
	assert.match(glue, /ttl_ms: Type\.Optional\(Type\.Number\(\{ minimum: 60_000, maximum: 604_800_000/);
	assert.match(glue, /runtime\.reconcile\(\)/);
	assert.doesNotMatch(start, /event\.reason|reason\s*(!==|===)/, "every session_start reason reconciles — no guard on the event's reason (pi reloads only an idle session, agent-session.js reload(): \"Wait for the current response to finish before reloading\")");
});

test("a kill never loses to an exit on disk: the owner's monitor_stop while another session has a watch on the job (an observed handle) → the registry says killed(stopped) and the other session lists killed(stopped), never exit unknown", { timeout: 20_000 }, async () => {
	const h1 = harness();
	h1.start("sleep 30", { description: "owned", persistent: true });
	const pgid = h1.rt.jobs.get("mon-1")!.pgid;
	const h2 = second(h1);
	h2.rt.reconcile();
	assert.equal(h2.rt.attach({ taskId: "mon-1" }).details.attached, true, "the other session watches the job through an observed handle");
	h1.rt.stop({ taskId: "mon-1" });
	await waitFor(() => (groupAlive(pgid) ? undefined : true), "the group to be gone", 6_000);
	await waitFor(() => (h2.rt.watches.size === 0 ? true : undefined), "the observer's watch to end with the exit", 6_000);
	await sleep(100);
	assert.equal(h1.rt.jobs.get("mon-1")!.state, "killed", "the owner's own memory says killed before any list(): its exit path reloads the record first");
	assert.equal(h2.rt.jobs.get("mon-1")!.state, "killed", "and the observer never turned it into an unknown exit");
	const onDisk = readRegistry(h1)!.jobs.find((job) => job.id === "mon-1")!;
	assert.equal(onDisk.state, "killed", `the registry keeps the kill (state ${onDisk.state}, watch ${JSON.stringify(onDisk.watch)})`);
	assert.equal(onDisk.killReason, "stopped");
	assert.match(h1.rt.list().text, /^- mon-1 \[bash\] owned — killed\(stopped\) after \d+s/m, "the owner too (its stale `exited` gives way to the disk's kill)");
	assert.match(h2.rt.list().text, /^- mon-1 \[bash\] owned — killed\(stopped\) after \d+s/m, "the observer lists the kill, not an unknown exit");
});

test("blocked transitions are persisted as they happen (a fact of the job, not of the watch): a raise and a lower are on disk at once, and another session's refresh sees them", { timeout: 20_000 }, async () => {
	const h1 = harness();
	h1.start("echo '::monitor-blocked:: Deploy?'; sleep 0.6; echo working; sleep 30", { description: "flag", persistent: true });
	const h2 = second(h1);
	await waitFor(() => (readRegistry(h1)!.jobs[0]?.blocked?.blocked === true ? true : undefined), "the raise on disk");
	assert.equal(h2.rt.jobs.get("mon-1"), undefined, "the other session has not loaded anything yet");
	assert.match(h2.rt.list().text, /blocked: Deploy\?/, "its refresh brings the persisted flag");
	await waitFor(() => (readRegistry(h1)!.jobs[0]?.blocked?.blocked === false ? true : undefined), "the lower on disk");
	assert.doesNotMatch(h2.rt.list().text, /blocked:/);
	await h2.stopAll();
});

test("AC (c) hot: a registry file that turns corrupt while the session runs → refresh renames it aside and returns without merging (the in-memory jobs stay); the next save writes a valid file again", { timeout: 20_000 }, async () => {
	const h = harness();
	h.start("sleep 30", { description: "hot", persistent: true });
	writeFileSync(registryPath(h), "{ corrupt");
	assert.match(h.rt.list().text, /^- mon-1 \[bash\] hot — running \d+s, watch attached$/, "nothing merged, nothing lost");
	assert.equal(existsSync(registryPath(h)), false, "the corrupt file was moved aside");
	assert.equal(existsSync(registryPath(h) + ".corrupt"), true);
	await h.stopAll();
	const onDisk = readRegistry(h)!;
	assert.equal(onDisk.jobs[0].state, "killed", "the next save replaced the corrupt file with a valid registry");
});

test("AC (f) notice: a job killed(ttl) at the reconcile is announced under \"Ended since the last shutdown\", with nothing still running", { timeout: 20_000 }, async () => {
	const h1 = harness();
	h1.start("sleep 30", { persistent: true, ttl_ms: 60_000 });
	h1.rt.shutdown();
	const h2 = second(h1, { now: () => Date.now() + 2 * 3_600_000 });
	const notice = h2.rt.reconcile()!;
	assert.match(notice.text, /^\[pi-monitor\] 0 jobs from an earlier run of this session are still running, unwatched; 1 job ended since the last shutdown\.\nEnded since the last shutdown:\n- mon-1 desc — killed\(ttl\) after \d+s · logs: .*; monitor_attach\("mon-1"\) for its last lines$/);
	assert.deepEqual(notice.details.running, []);
	assert.equal(notice.details.ended[0].killReason, "ttl");
	await waitFor(() => (h2.rt.jobs.get("mon-1")!.state === "killed" ? true : undefined), "killed");
});

test("attach on a job of another session replays the blocked marker from its logs when the record does not carry it", { timeout: 20_000 }, async () => {
	const h1 = harness();
	h1.start("echo '::monitor-blocked:: Ship?'; sleep 30", { description: "replay", persistent: true });
	await waitFor(() => (h1.rt.jobs.get("mon-1")!.blocked.blocked ? true : undefined), "the live flag");
	h1.rt.shutdown();
	// The record on disk says not blocked (as an older file would): only the logs know.
	const file = readRegistry(h1)!;
	file.jobs[0].blocked = { blocked: false, question: undefined };
	writeFileSync(registryPath(h1), JSON.stringify(file));
	const h2 = second(h1, other);
	h2.rt.list(); // loaded through a refresh, no reconcile
	assert.equal(h2.rt.jobs.get("mon-1")!.blocked.blocked, false);
	const attach = h2.rt.attach({ taskId: "mon-1" });
	assert.equal(attach.details.blocked, true, "the attach replayed the marker");
	assert.equal(attach.details.question, "Ship?");
	assert.match(attach.text, /The job is blocked: Ship\?\./);
	await h2.stopAll();
});

test("a failed registry write is reported once per runtime (console.error), and reported again after a write succeeded in between", { timeout: 20_000 }, async () => {
	const h = harness();
	const other = second(h); // a runtime whose saves go through `reconcile()`
	const errors: string[] = [];
	const original = console.error;
	console.error = (...args: unknown[]) => {
		errors.push(args.map(String).join(" "));
	};
	try {
		chmodSync(h.dir, 0o500);
		other.rt.reconcile(); // cannot write (EACCES on the temp file)
		other.rt.reconcile();
		assert.equal(errors.length, 1, `one report for repeated failures (${errors.length})`);
		assert.match(errors[0], /jobs\.json/);
		chmodSync(h.dir, 0o700);
		other.rt.reconcile();
		chmodSync(h.dir, 0o500);
		other.rt.reconcile();
		assert.equal(errors.length, 2, "a success resets the report");
	} finally {
		console.error = original;
		chmodSync(h.dir, 0o700);
	}
});

test("#16: a flagged notifyOn survives the reload — the registry stores /tick/i, and a later session's monitor_attach (no policy parameter) restores the same regex, flag included", { timeout: 20_000 }, async () => {
	const h1 = harness({ flushMs: 150 });
	h1.start('sleep 30', { notifyOn: "/tick/i", persistent: true, description: "flagged" });
	const onDisk = JSON.parse(readFileSync(registryPath(h1), "utf8")) as { jobs: { policy: { notifyOn?: string } }[] };
	assert.equal(onDisk.jobs[0].policy.notifyOn, "/tick/i", "the flags travel in the registry text");
	h1.rt.shutdown();
	await sleep(50);
	const h2 = second(h1, { flushMs: 150 });
	h2.rt.reconcile();
	const restored = h2.rt.attach({ taskId: "mon-1" });
	assert.equal(restored.details.attached, true);
	assert.equal(restored.details.policyRestored, true);
	assert.equal(restored.details.notifyOn, "/tick/i", "the attach result names the restored regex with its flag");
	assert.match(restored.text, /Only lines matching \/tick\/i become events/, restored.text);
	const re = h2.rt.jobs.get("mon-1")!.policy.notifyOn;
	assert.equal(re?.source, "tick");
	assert.equal(re?.flags, "i", "the reloaded policy compiles the same regex as the first session's");
	// The restored filter works on the new output: a TICK line is an event, a tock line is not (written by a second process into the job's log).
	appendFileSync(logPaths(h2.dir, "mon-1").stdout, "tock 1\n");
	await sleep(200);
	assert.deepEqual(h2.events().flatMap((n) => n.lines), [], "tock is not an event");
	appendFileSync(logPaths(h2.dir, "mon-1").stdout, "TICK 2\n");
	const delivered = await waitFor(() => (h2.events().flatMap((n) => n.lines).length >= 1 ? h2.events() : undefined), "the TICK line", 1_500).catch(() => []);
	assert.deepEqual(delivered.flatMap((n) => n.lines), ["TICK 2"], "TICK is, under the restored /tick/i");
	await h1.stopAll();
});
