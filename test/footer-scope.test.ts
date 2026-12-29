import assert from "node:assert/strict";
import test, { after } from "node:test";

import { notBlocked } from "../src/blocked.ts";
import { formatFooter, type FooterLine } from "../src/footer.ts";
import type { JobRecord } from "../src/jobs.ts";
import { logPaths } from "../src/paths.ts";
import { resolveWatchPolicy } from "../src/policy.ts";
import type { MonitorRuntimeOptions } from "../src/runtime.ts";
import { harness, jobState, teardown, waitGone, waitFor, type Harness } from "./helpers.ts";

/**
 * The footer is scoped to the session's directory: two runtimes share one
 * registry — a session working in `A` and one in `B` — and each shows its own
 * directory's jobs in full plus what it touched (attached, stopped,
 * TTL-killed from there); every other running job is one collapsed count.
 * The session's cwd is pinned through the runtime's `sessionCwd()` seam and
 * the recorded cwd of a job through the static `cwd` option, so no directory
 * has to exist. Every process group created is recorded and killed on
 * `teardown()`.
 */
after(teardown);

const A = "/sessions/a";
const B = "/sessions/b";

/** A session working in `cwd`, on a registry of its own. */
function session(cwd: string, overrides: Partial<MonitorRuntimeOptions> = {}): Harness {
	return harness({ cwd, sessionCwd: () => cwd, ...overrides });
}

/** A second session working in `cwd`, on the first one's registry (the same `jobs.json`). */
function peer(first: Harness, cwd: string, overrides: Partial<MonitorRuntimeOptions> = {}): Harness {
	return { ...harness({ cwd, sessionCwd: () => cwd, logDirectory: first.dir, ...overrides }), dir: first.dir };
}

/** The footer line of a session, as the glue renders it. */
function footerLine(h: Harness): FooterLine | undefined {
	const source = h.rt.footerJobs();
	return formatFooter(source.jobs, Date.now(), { elsewhere: source.elsewhere });
}

test("AC (a): a job in A and one in B → A's footer lists its own and counts the other: `monitor 2 running · mon-1 … · +1 elsewhere`; B's is the mirror image", { timeout: 20_000 }, async () => {
	const a = session(A);
	const b = peer(a, B);
	a.start("sleep 30", { description: "a one" }); // mon-1
	b.start("sleep 30", { description: "b one" }); // mon-2 (b's start reloads the registry: the id is fresh)
	a.rt.list(); // as every tool does: the other session's job is known here from now on
	const source = a.rt.footerJobs();
	assert.deepEqual(source.jobs.map((job) => [job.id, job.description, job.state]), [["mon-1", "a one", "running"]]);
	assert.equal(source.elsewhere, 1, "mon-2 runs, elsewhere: counted, not listed");
	const line = footerLine(a)!;
	assert.match(line.text, /^monitor 2 running · mon-1 a one \d+s · \+1 elsewhere$/);
	assert.equal(line.running, 2, "`monitor N running` counts every running job");
	assert.equal(line.tone, "dim");
	assert.equal(line.segments.at(-1)?.text, " · +1 elsewhere");
	assert.equal(line.segments.at(-1)?.tone, "dim");

	b.rt.list();
	const mirror = b.rt.footerJobs();
	assert.deepEqual(mirror.jobs.map((job) => job.id), ["mon-2"]);
	assert.equal(mirror.elsewhere, 1);
	assert.match(footerLine(b)!.text, /^monitor 2 running · mon-2 b one \d+s · \+1 elsewhere$/);
});

test("AC (b): a job started in B and attached from A is in A's footer in full — after its watch ended at the deadline while it keeps running, and after it ended in A (stopped from A: killed; exited on its own: its outcome)", { timeout: 20_000 }, async () => {
	const a = session(A);
	const b = peer(a, B);
	b.start("sleep 30", { description: "b long" }); // mon-1
	b.start("sleep 1", { description: "b short", persistent: true }); // mon-2
	b.rt.shutdown(); // B's session ends: from here on only A observes these jobs (their exits are A's to record)
	a.rt.list();
	assert.equal(footerLine(a)?.text, "monitor 2 running · +2 elsewhere", "untouched so far: both collapsed");

	assert.equal(a.rt.attach({ taskId: "mon-1", timeout_ms: 400 }).details.attached, true);
	assert.equal(a.rt.attach({ taskId: "mon-2", persistent: true }).details.attached, true);
	let source = a.rt.footerJobs();
	assert.deepEqual(source.jobs.map((job) => job.id), ["mon-1", "mon-2"]);
	assert.equal(source.elsewhere, 0);
	assert.match(footerLine(a)!.text, /^monitor 2 running · mon-1 b long \d+s · mon-2 b short \d+s$/, "no `+N elsewhere` for a touched job");

	// The watch on mon-1 ends at its deadline; the job keeps running and stays in full: the touched set outlives the watch.
	await waitFor(() => a.finals().find((n) => n.reason === "deadline"), "A's deadline on mon-1");
	assert.equal(jobState(a, "mon-1").state, "running");
	source = a.rt.footerJobs();
	assert.deepEqual(source.jobs.map((job) => job.id), ["mon-1", "mon-2"], "still in full after the deadline");
	assert.equal(source.elsewhere, 0);
	assert.match(footerLine(a)!.text, /^monitor 2 running · mon-1 b long \d+s · mon-2 b short \d+s$/);

	// mon-2 ends while A observes it: its outcome stays in A's footer in full (unknown: not a child of this pi).
	await waitFor(() => (jobState(a, "mon-2").state === "exited" ? true : undefined), "mon-2's exit, recorded by A's observer");
	source = a.rt.footerJobs();
	assert.deepEqual(source.jobs.map((job) => [job.id, job.state, job.exit?.code]), [["mon-1", "running", undefined], ["mon-2", "exited", null]]);
	assert.equal(source.elsewhere, 0);
	assert.match(footerLine(a)!.text, /^monitor 1 running · mon-1 b long \d+s · mon-2 b short exit unknown$/);

	// Stopped from A: signalled here → touched → its `killed` stays in full.
	assert.equal(a.rt.stop({ taskId: "mon-1" }).details.stopped[0], "mon-1");
	await waitGone(a, "mon-1");
	source = a.rt.footerJobs();
	assert.deepEqual(source.jobs.map((job) => [job.id, job.state]), [["mon-1", "killed"], ["mon-2", "exited"]]);
	assert.equal(source.elsewhere, 0);
	assert.equal(footerLine(a)!.text, "monitor 0 running · mon-1 b long killed · mon-2 b short exit unknown");
});

test("AC (c): a blocked job in B never touched by A → A shows `+1 elsewhere` with no ⛔ (dim); a session in B shows the ⛔", { timeout: 20_000 }, async () => {
	const a = session(A);
	const b = peer(a, B);
	b.start('echo "::monitor-blocked:: Deploy to prod? [y/n]"; sleep 30', { description: "deploy", persistent: true }); // mon-1
	await waitFor(() => (jobState(b, "mon-1").blocked.blocked ? true : undefined), "the flag in B");
	a.rt.list();
	const source = a.rt.footerJobs();
	assert.deepEqual(source.jobs, []);
	assert.equal(source.elsewhere, 1);
	const line = footerLine(a)!;
	assert.equal(line.text, "monitor 1 running · +1 elsewhere");
	assert.doesNotMatch(line.text, /⛔/, "a blocked job of another directory is not this session's to answer");
	assert.equal(line.tone, "dim");
	assert.match(footerLine(b)!.text, /^monitor 1 running · ⛔ mon-1 deploy \d+s$/);
	assert.equal(b.rt.footerJobs().elsewhere, 0);
});

test("AC (d): jobs only in B, none touched → A's footer is `monitor 1 running · +1 elsewhere`, not empty; a job of B that ends during A's runtime is not in A's footer; with nothing running anywhere the status is cleared as today", { timeout: 20_000 }, async () => {
	const a = session(A);
	const b = peer(a, B);
	b.start("sleep 30", { description: "b one" }); // mon-1
	a.rt.list();
	assert.equal(footerLine(a)!.text, "monitor 1 running · +1 elsewhere");

	b.start("echo done", { description: "b two" }); // mon-2, ends at once — during A's runtime, unknown to A until it reloads
	await waitFor(() => (jobState(b, "mon-2").state === "exited" ? true : undefined), "mon-2's exit");
	a.rt.list();
	let source = a.rt.footerJobs();
	assert.deepEqual(source.jobs, [], "an outcome of another directory is not this session's footer business");
	assert.equal(source.elsewhere, 1, "only the running one is counted");
	assert.equal(footerLine(a)!.text, "monitor 1 running · +1 elsewhere");
	// A's listing names B's jobs with their directory (the cwd suffix); the footer is what scopes them away.
	// (and the note a listing ends with when it holds a running job of another session: mon-1 is B's)
	assert.match(a.rt.list().text, /^- mon-1 \[bash\] b one — running \d+s, watch attached · \[\/sessions\/b\]\n- mon-2 \[bash\] b two — exit 0 after \d+s, watch ended\(exit\) · \[\/sessions\/b\]\nA job of another pi session [^\n]*checked when listed[^\n]*$/);

	a.rt.stop({ taskId: "mon-1" }); // A stops it: touched, so its outcome is A's to show — then nothing runs anywhere
	await waitGone(a, "mon-1");
	assert.equal(footerLine(a)!.text, "monitor 0 running · mon-1 b one killed");

	// A fresh session in A, told its id: it owns nothing — the ended jobs stay the registry's business (listed by all, in the footer of
// no session but the one that touched them, announced only to their owner — NUT-186) — so no line, and no notice.
	const next = peer(a, A, { owner: () => ({ sessionId: "sess-fresh" }) });
	assert.equal(next.rt.reconcile(), undefined, "a fresh session owns nothing: it is told nothing");
	assert.deepEqual(next.rt.footerJobs(), { jobs: [], elsewhere: 0 });
	assert.equal(footerLine(next), undefined, "the status is cleared as today");
});

test("a record with no cwd (a file `isStoredJobLike` accepts) is shown in full, never collapsed", { timeout: 20_000 }, () => {
	const a = session(A);
	const now = Date.now();
	const record: JobRecord = { id: "mon-7", description: "legacy", command: "sleep 30", cwd: A, pid: 1, pgid: 1, startedAt: now - 5_000, state: "running", exit: undefined, endedAt: undefined, logs: logPaths(a.dir, "mon-7"), policy: resolveWatchPolicy({}), blocked: notBlocked(), watch: { status: "attached" } };
	delete (record as { cwd?: string }).cwd;
	a.rt.jobs.add(record);
	const source = a.rt.footerJobs();
	assert.deepEqual(source.jobs.map((job) => job.id), ["mon-7"]);
	assert.equal(source.elsewhere, 0);
	assert.equal(footerLine(a)!.text, "monitor 1 running · mon-7 legacy 5s");
});

test("TTL-killed here: a job of B whose TTL expired is killed by A's reconcile → touched → its `killed` outcome is in A's footer in full; the kill is announced to B's next start only (its owner), never to A", { timeout: 20_000 }, async () => {
	const b = session(B, { owner: () => ({ sessionId: "sess-b" }) });
	b.start("sleep 30", { persistent: true, ttl_ms: 60_000, description: "ttl" }); // mon-1
	b.rt.shutdown(); // the TTL timer went with B's runtime: the next session's reconcile applies it
	const later = { now: () => Date.now() + 2 * 3_600_000 }; // two hours later
	const a = peer(b, A, { ...later, owner: () => ({ sessionId: "sess-a" }) });
	assert.equal(a.rt.reconcile(), undefined, "A is told nothing: the job is B's (killed all the same — the TTL is the registry's business)");
	assert.equal(a.rt.jobs.get("mon-1")!.state, "killed", "killed at the reconcile");
	await waitGone(a, "mon-1");
	const source = a.rt.footerJobs();
	assert.deepEqual(source.jobs.map((job) => [job.id, job.state]), [["mon-1", "killed"]]);
	assert.equal(source.elsewhere, 0);
	assert.equal(footerLine(a)!.text, "monitor 0 running · mon-1 ttl killed");
	assert.match(peer(b, B, { ...later, owner: () => ({ sessionId: "sess-b" }) }).rt.reconcile()!.text, /- mon-1 ttl — killed\(ttl\) after 7200s/, "B, started again, hears how its job ended");
});

test("started here is shown in full whatever directory the record says (the recorded cwd and the session's cwd are the same in pi; this pins the start as a touch of its own)", { timeout: 20_000 }, async () => {
	const a = session(A, { cwd: B }); // every job it starts is recorded in B, as a spawn from another directory would be
	a.start("sleep 30", { description: "elsewhere by record" });
	const source = a.rt.footerJobs();
	assert.deepEqual(source.jobs.map((job) => job.id), ["mon-1"]);
	assert.equal(source.elsewhere, 0);
	assert.equal(footerLine(a)!.text, "monitor 1 running · mon-1 elsewhere by record 0s");
});
