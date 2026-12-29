import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { after } from "node:test";

import { groupAlive } from "../src/job.ts";
import { parse, REGISTRY_FILE_NAME } from "../src/registry-file.ts";
import type { MonitorRuntimeOptions } from "../src/runtime.ts";
import { harness, teardown, waitFor, type Harness } from "./helpers.ts";

/**
 * The owner of a job (NUT-186): every job records the pi session that
 * started it, and a session start is told about its own jobs only — the
 * ones still running and the ones that ended since that session's own last
 * shutdown. Two sessions are two runtimes over one registry directory, each
 * with its own `owner` (what the glue feeds from
 * `ctx.sessionManager.getSessionId()`); a reload of a session is a second
 * runtime with the same owner. Real processes; the registry is read back
 * from `jobs.json`.
 */
after(teardown);

const A = "/sessions/a";
const B = "/sessions/b";

const registryPath = (h: Harness) => join(h.dir, REGISTRY_FILE_NAME);
const onDisk = (h: Harness) => parse(readFileSync(registryPath(h), "utf8"))!;

/** A pi session working in `cwd`, owning what it starts as `sessionId`: its own registry, or `over`'s (the same `jobs.json`). */
function session(cwd: string, sessionId: string | undefined, overrides: Partial<MonitorRuntimeOptions> = {}): Harness {
	return harness({ cwd, sessionCwd: () => cwd, ...(sessionId === undefined ? {} : { owner: () => ({ sessionId }) }), ...overrides });
}

/** Another runtime of the first one's registry — another session, or the same one restarted (`sessionId`). */
function again(first: Harness, cwd: string, sessionId: string | undefined, overrides: Partial<MonitorRuntimeOptions> = {}): Harness {
	return { ...session(cwd, sessionId, { logDirectory: first.dir, ...overrides }), dir: first.dir };
}

const gone = (h: Harness, id: string) => waitFor(() => (groupAlive(h.rt.jobs.get(id)!.pgid) ? undefined : true), `${id} gone`, 6_000);

test("NUT-186: a job started by a session carries its owner — { sessionId, paneId } in memory and in jobs.json; its shutdown records the time under that session id; a runtime told no session records neither", { timeout: 20_000 }, async () => {
	const h = harness({ owner: () => ({ sessionId: "sess-a", paneId: "w1:p1" }) });
	h.start("sleep 30", { description: "owned", persistent: true });
	assert.deepEqual(h.rt.jobs.get("mon-1")!.owner, { sessionId: "sess-a", paneId: "w1:p1" }, "in memory");
	assert.deepEqual(onDisk(h).jobs[0].owner, { sessionId: "sess-a", paneId: "w1:p1" }, "and in the registry");
	h.rt.shutdown();
	const file = onDisk(h);
	assert.deepEqual(file.shutdowns, { "sess-a": file.lastShutdownAt }, "the shutdown time is recorded under the session's id");
	await h.stopAll();

	const bare = harness();
	bare.start("sleep 30", { description: "no session", persistent: true });
	assert.equal("owner" in bare.rt.jobs.get("mon-1")!, false, "no session id, no owner");
	bare.rt.shutdown();
	assert.deepEqual(onDisk(bare).shutdowns, {}, "and no shutdown time under any id");
	await bare.stopAll();
});

test("NUT-186 AC: two pi sessions, A and B, with different cwds — A starts a job; B's start is told nothing (and still lists A's job); A's reload is told about its job", { timeout: 20_000 }, async () => {
	const a = session(A, "sess-a");
	a.start("sleep 30", { description: "a one", persistent: true });
	a.rt.shutdown();

	const b = again(a, B, "sess-b");
	assert.equal(b.rt.reconcile(), undefined, "B is told nothing: the job is not its own");
	const listed = b.rt.list();
	assert.match(listed.text, /^- mon-1 \[bash\] a one — running \d+s, watch ended\(detached\) · \[\/sessions\/a\] · \[session sess-a\]$/m, "the registry is still one: B lists A's job, with its directory and its owner");
	assert.match(listed.text, /\nA job of another pi session [^\n]*$/, "then the note");
	assert.deepEqual(listed.details.jobs[0].owner, { sessionId: "sess-a" }, "and the details name the owner");
	assert.match(b.rt.lines()[0], /^- mon-1 \[bash\] a one — running \d+s, watch ended\(detached\) · 0 events · \S+ · \S+ · \[\/sessions\/a\] · \[session sess-a\]$/, "/monitors names it too, last");
	assert.match(a.rt.list().text, /^- mon-1 \[bash\] a one — running \d+s, watch ended\(detached\)$/, "A's own listing names no owner");
	assert.deepEqual(onDisk(b).shutdowns, { "sess-a": onDisk(b).lastShutdownAt }, "B's start wrote no shutdown of its own");

	const reloaded = again(a, A, "sess-a");
	const notice = reloaded.rt.reconcile()!;
	assert.match(notice.text, /^\[pi-monitor\] 1 job from an earlier run of this session is still running, unwatched; 0 jobs ended since the last shutdown\.\nStill running \(not watched again — their logs keep growing\):\n- mon-1 a one — running \d+s, expires in (23h 59m|24h 00m) · monitor_attach\(\{"taskId": "mon-1"\}\) to watch it again, monitor_stop to end it$/);
	assert.deepEqual(notice.details.running.map((job: { taskId: string }) => job.taskId), ["mon-1"]);
	assert.deepEqual(notice.details.ended, []);
	await reloaded.stopAll();
});

/** A job of another session to act on: A (in A) started `a one` and shut down; B (in B) reconciled — told nothing — and holds the job as a foreign one. */
async function foreignJob(): Promise<{ a: Harness; b: Harness }> {
	const a = session(A, "sess-a");
	a.start("sleep 30", { description: "a one", persistent: true });
	a.rt.shutdown();
	const b = again(a, B, "sess-b");
	assert.equal(b.rt.reconcile(), undefined);
	return { a, b };
}

test("NUT-186: monitor_attach names the owner of a job another session started — `Attached to job mon-1 [/sessions/a] [session sess-a] (…)`, and the same id in its second-watch refusal and its answer on the ended job", { timeout: 20_000 }, async () => {
	const { b } = await foreignJob();
	const attached = b.rt.attach({ taskId: "mon-1" });
	assert.equal(attached.details.attached, true);
	assert.match(attached.text, /^Attached to job mon-1 \[\/sessions\/a\] \[session sess-a\] \(a one, running \d+s\): /, "the answer names the directory, then the owner");
	assert.match(b.rt.attach({ taskId: "mon-1" }).text, /^mon-1 \[\/sessions\/a\] \[session sess-a\] \(a one\) already has an active watch — one watch per job\. /, "the refusal of a second watch too");
	b.rt.stop({ taskId: "mon-1" });
	await gone(b, "mon-1");
	assert.match(b.rt.attach({ taskId: "mon-1" }).text, /^Job mon-1 \[\/sessions\/a\] \[session sess-a\] \(a one\) already ended: killed\(stopped\) after \d+s\. No watch was created\./, "and the answer on the ended job");
});

test("NUT-186: monitor_stop names the owner of a job another session started — `Stopped mon-1 [/sessions/a] [session sess-a] (…)`, and the same id in its nothing-to-stop answer", { timeout: 20_000 }, async () => {
	const { b } = await foreignJob();
	assert.match(b.rt.stop({ taskId: "mon-1" }).text, /^Stopped mon-1 \[\/sessions\/a\] \[session sess-a\] \(a one\): its process group was signalled/, "the answer names the directory, then the owner");
	await gone(b, "mon-1");
	assert.match(b.rt.stop({ taskId: "mon-1" }).text, /^mon-1 \[\/sessions\/a\] \[session sess-a\] \(a one\) already ended \(killed\(stopped\) after \d+s\); nothing to stop\.$/, "the nothing-to-stop answer too");
	assert.equal(b.rt.stop({ taskId: "mon-1" }).details.stopped.length, 0);
});

test("NUT-186 AC: a job that ends while nobody watches is announced at the next start of its owner only (exit unknown, its logs kept) — even though another session shut down after it ended; a /new session is told nothing and the job stays in the registry", { timeout: 20_000 }, async () => {
	const a = session(A, "sess-a");
	a.start("echo done; sleep 0.4", { description: "ended while down", persistent: true });
	const pgid = a.rt.jobs.get("mon-1")!.pgid;
	a.rt.shutdown(); // pi "crashes" before the exit is observed: the record stays running on disk
	await waitFor(() => (groupAlive(pgid) ? undefined : true), "the job to die on its own", 6_000);
	assert.equal(onDisk(a).jobs[0].state, "running");

	const b = again(a, B, "sess-b");
	assert.equal(b.rt.reconcile(), undefined, "B's start is told nothing");
	assert.equal(b.rt.jobs.get("mon-1")!.state, "exited", "but B's reconcile records the death: the registry is one");
	assert.equal(existsSync(b.rt.jobs.get("mon-1")!.logs.stdout), true, "the logs are kept");
	b.rt.shutdown(); // B shuts down after the job ended: the registry's latest shutdown is later than the job's end

	const reloaded = again(a, A, "sess-a");
	const notice = reloaded.rt.reconcile()!;
	assert.match(notice.text, /^\[pi-monitor\] 0 jobs from an earlier run of this session are still running, unwatched; 1 job ended since the last shutdown\.\nEnded since the last shutdown:\n- mon-1 ended while down — exit unknown after \d+s · logs: .*mon-1\.stdout\.log \(stderr: .*mon-1\.stderr\.log\); monitor_attach\("mon-1"\) for its last lines$/);
	assert.deepEqual(notice.details.running, []);
	assert.deepEqual(notice.details.ended[0].exit, { code: null, signal: null }, "exit unknown");
	assert.match(readFileSync(reloaded.rt.jobs.get("mon-1")!.logs.stdout, "utf8"), /done/, "its logs are kept");

	const next = again(a, A, "sess-new"); // a /new after that: a new owner, told nothing
	assert.equal(next.rt.reconcile(), undefined, "the old session's job is not announced to the new session");
	assert.equal(next.rt.jobs.get("mon-1")!.state, "exited", "and it stays in the registry until pruned");
});

test("NUT-186 AC: records without an owner (a jobs.json from before the change) load, are listed, and are never announced; a corrupt file still loads as empty", { timeout: 20_000 }, async () => {
	const old = session(A, undefined); // what the previous version wrote: no owner, no per-session shutdown
	old.start("sleep 30", { description: "legacy", persistent: true });
	old.rt.shutdown();
	const file = onDisk(old);
	assert.equal("owner" in file.jobs[0], false);
	assert.deepEqual(file.shutdowns, {});
	writeFileSync(registryPath(old), JSON.stringify({ version: 1, lastShutdownAt: file.lastShutdownAt, nextId: file.nextId, jobs: file.jobs })); // the old file shape, without `shutdowns`

	const current = again(old, A, "sess-a");
	assert.equal(current.rt.reconcile(), undefined, "never announced, even to a session that owns a job of its own");
	current.start("echo mine", { description: "mine", persistent: true });
	await waitFor(() => (current.rt.jobs.get("mon-2")!.state === "exited" ? true : undefined), "mon-2's exit");
	current.rt.shutdown();
	assert.equal(again(old, A, "sess-a").rt.reconcile(), undefined, "mon-1 is nobody's, and mon-2 ended before this session's shutdown: nothing to announce");
	assert.match(current.rt.list().text, /^- mon-1 \[bash\] legacy — running \d+s, watch ended\(detached\)\n- mon-2 \[bash\] mine — exit 0 after \d+s/m, "both are listed");
	await current.stopAll();

	writeFileSync(registryPath(old), "{ this is not json");
	const fromCorrupt = again(old, A, "sess-a");
	assert.equal(fromCorrupt.rt.reconcile(), undefined, "an empty registry, no crash");
	assert.equal(fromCorrupt.rt.list().text, "No running monitors.");
});

test("NUT-186 README: the restart section says the notice is scoped to the owner (every job records its session; /reload keeps the id; /new is another owner, told nothing; a job that ended unwatched is announced to its owner only; old records are never announced), the listings name the owner, the registry shape carries shutdowns, and the smoke's restart path continues the same session", () => {
	const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
	const section = readme.slice(readme.indexOf("## What happens across restarts"), readme.indexOf("## Development"));
	for (const pattern of [
		/\*\*The notice is scoped to the owner\.\*\*/,
		/`owner\.sessionId`, from `ctx\.sessionManager\.getSessionId\(\)`/,
		/`owner\.paneId` is the herdr pane that session runs in, `HERDR_PANE_ID` — a label for the listings, never the key/,
		/A session is told at a start only about \*\*its own\*\* jobs, compared against \*\*its own\*\* last shutdown/,
		/`\/reload` keeps the session id and so hears about the jobs it started before the reload/,
		/a session started for another project hears nothing of the jobs other sessions left running/,
		/announced at the next start of its owner only \(`exit unknown`, its logs kept\)/,
		/an old `jobs\.json`\) is listed and never announced/,
		/` \· \[pane w5Q:p1\]` under herdr, ` \· \[session <id>\]` outside it/,
		/`\{ version: 1, lastShutdownAt, shutdowns, nextId, jobs: \[\.\.\.\] \}`/,
	]) {
		assert.match(section, pattern, `README mentions ${pattern}`);
	}
	assert.match(readme, /start \*\*that session\*\* again \(`pi -c`, the most recent session of the directory\)/, "the smoke's restart path continues the session that started the job");
	assert.match(readme, /A new session instead \(`--no-session`, or a session started in another directory\) gets no message and still lists the job, named with its owner/);
	assert.doesNotMatch(section, /reconciles the registry and appends the `detached-jobs` message/, "the new session of a /new is no longer said to receive the notice");
	assert.doesNotMatch(readme, /#[0-9]+|issue [0-9]+|NUT-/, "the README names no ticket");
});

test("NUT-186: a session with no shutdown time of its own (pi crashed: no session_shutdown) is told about every job it owns that the registry still lists — the running ones and the ended ones", { timeout: 20_000 }, async () => {
	const a = session(A, "sess-a");
	a.start("echo hi", { description: "quick", persistent: true }); // mon-1 ends at once, its exit recorded by its handle
	a.start("sleep 30", { description: "long", persistent: true });
	await waitFor(() => (a.rt.jobs.get("mon-1")!.state === "exited" ? true : undefined), "mon-1's exit");
	// No shutdown: the runtime "crashes" with its jobs recorded and no shutdown time under its id.
	const restarted = again(a, A, "sess-a");
	const notice = restarted.rt.reconcile()!;
	assert.match(notice.text, /^\[pi-monitor\] 1 job from an earlier run of this session is still running, unwatched; 1 job ended since the last shutdown\./);
	assert.match(notice.text, /^- mon-1 quick — exit 0 after \d+s · logs: /m);
	await restarted.stopAll();
});
