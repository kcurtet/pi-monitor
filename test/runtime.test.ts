import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

import { groupAlive } from "../src/job.ts";
import { renderNotice } from "../src/notice.ts";
import { logPaths } from "../src/paths.ts";
import { MonitorRuntime, type MonitorRuntimeOptions } from "../src/runtime.ts";
import type { Notice } from "../src/watch-core.ts";

/**
 * The operations behind the tools (start, attach, stop, list, shutdown) on the
 * Node-only runtime, with real processes; the glue only maps `deliver` to
 * `pi.sendMessage`. Every process group created is recorded and killed
 * (SIGKILL, by pgid only — never by name) on teardown.
 */
const pgids: number[] = [];
const dirs: string[] = [];
after(() => {
	for (const pgid of pgids) {
		if (pgid <= 0) continue;
		try {
			process.kill(-pgid, "SIGKILL");
		} catch {
			// already gone
		}
	}
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor<T>(probe: () => T | undefined, what: string, timeoutMs = 10_000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = probe();
		if (value !== undefined) return value;
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await sleep(20);
	}
}

interface Recorded extends Notice {
	text: string;
}

interface Harness {
	rt: MonitorRuntime;
	notices: Recorded[];
	dir: string;
	finals(): Recorded[];
	/** What `monitor` does, recording the job's pgid for teardown. */
	start(command: string, params?: { description?: string; timeout_ms?: number; persistent?: boolean }): ReturnType<MonitorRuntime["start"]>;
}

function harness(overrides: Partial<MonitorRuntimeOptions> = {}): Harness {
	const dir = mkdtempSync(join(tmpdir(), "pi-monitor-rt-"));
	dirs.push(dir);
	const notices: Recorded[] = [];
	const rt = new MonitorRuntime({
		deliver: (notice) => notices.push({ ...notice, text: renderNotice(notice.watch, notice.lines, notice.isFinal, notice.reason) }),
		logDirectory: dir,
		pollMs: 25,
		flushMs: 80,
		...overrides,
	});
	return {
		rt,
		notices,
		dir,
		finals: () => notices.filter((n) => n.isFinal),
		start: (command, params = {}) => {
			const result = rt.start({ command, description: params.description ?? "desc", timeout_ms: params.timeout_ms, persistent: params.persistent });
			const pgid = rt.jobs.get(result.details.taskId)?.pgid ?? 0;
			if (pgid > 0) pgids.push(pgid);
			return result;
		},
	};
}

const TICKER = `for i in 1 2 3 4; do echo "t$i"; sleep 1; done`;

async function waitGroupGone(pgid: number, ms = 6_000): Promise<void> {
	await waitFor(() => (groupAlive(pgid) ? undefined : true), `group ${pgid} to be gone`, ms);
	assert.throws(() => process.kill(-pgid, 0), { code: "ESRCH" });
}

test("AC (b): on a job whose watch ended at the deadline, monitor_attach delivers its new output again and a second deadline behaves the same way", { timeout: 20_000 }, async () => {
	const h = harness();
	// t2 is written 1.0 s after the start: a 1.5 s deadline leaves it 500 ms to reach the disk.
	const started = h.start(TICKER, { timeout_ms: 1_500 });
	const id = started.details.taskId;
	assert.match(started.text, /^Monitor started \(task mon-1, command, watch ends in 2s unless the job exits first — the job itself keeps running\)\. Logs: .*mon-1\.stdout\.log \(stderr: .*mon-1\.stderr\.log\)\./);
	const first = await waitFor(() => h.finals().find((n) => n.reason === "deadline"), "the first deadline notice");
	const pgid = h.rt.jobs.get(id)!.pgid;
	assert.equal(groupAlive(pgid), true, "the job survived its watch's deadline");
	assert.equal(h.rt.jobs.get(id)!.state, "running");
	assert.match(h.rt.list().text, /^- mon-1 \[bash\] desc — running \d+s, watch ended\(deadline\)$/);
	const seenBefore = h.notices.length;
	const linesBefore = h.notices.flatMap((n) => n.lines);

	// t3 comes at 2.0 s and t4 at 3.0 s: attached at ~1.5 s with a 1.2 s watch, its deadline (2.7 s) sits 700 ms after t3 and 1.3 s before the job ends.
	const attached = h.rt.attach({ taskId: id, timeout_ms: 1_200 });
	assert.equal(attached.details.attached, true);
	assert.match(attached.text, /^Attached to job mon-1 \(desc, running \d+s\): its new output from now on is delivered as events/);
	assert.match(h.rt.list().text, /, watch attached$/);

	const second = await waitFor(() => h.finals().filter((n) => n.reason === "deadline").length === 2 ? h.finals().at(-1) : undefined, "the second deadline notice");
	const newLines = h.notices.slice(seenBefore).flatMap((n) => n.lines);
	assert.ok(newLines.length >= 1, `the attached watch delivered new lines: ${JSON.stringify(h.notices.slice(seenBefore).map((n) => n.text))}`);
	for (const line of newLines) {
		assert.ok(!linesBefore.includes(line), `nothing replayed: ${line}`);
		assert.match(line, /^t[3-4]$/, `only output written after the attach: ${line}`);
	}
	assert.ok(second.text.includes("The job is still running") && second.text.includes('monitor_attach({"taskId": "mon-1"})'), second.text);
	assert.equal(groupAlive(pgid), true, "still alive after the second deadline");
	assert.equal(h.rt.list().text.split("\n").length, 1);

	// The job ends while nobody watches: its exit is still recorded, and the result is a normal exit (not a kill).
	const exited = await waitFor(() => (h.rt.jobs.get(id)!.state === "exited" ? h.rt.jobs.get(id) : undefined), "the job to exit unwatched", 8_000);
	assert.deepEqual(exited.exit, { code: 0, signal: null });
	assert.equal(h.finals().filter((n) => /^exited/.test(n.reason ?? "")).length, 0, "no notice for an unwatched exit");
	const finalsBeforeExit = h.finals().length;
	await sleep(200);
	assert.equal(h.finals().length, finalsBeforeExit, "an unwatched exit sends no notice");
	assert.equal(groupAlive(pgid), false);
});

test("AC (c): a job that exited while unwatched → monitor_attach returns the exit code and the last lines, and no watch is created", { timeout: 20_000 }, async () => {
	const h = harness();
	// 250 ms deadline, job of 600 ms: the watch ends 350 ms before the job, on a loaded machine too.
	h.start("sleep 0.6; echo done; echo err >&2", { timeout_ms: 250 }); // outlives its watch
	const deadline = await waitFor(() => h.finals()[0], "the deadline notice");
	assert.equal(deadline.reason, "deadline");
	await waitFor(() => (h.rt.jobs.get("mon-1")!.state === "exited" ? true : undefined), "the job to exit unwatched");
	await sleep(150); // its output is on disk
	const noticesBefore = h.notices.length;

	const result = h.rt.attach({ taskId: "mon-1" });
	const logs = logPaths(h.dir, "mon-1");
	assert.equal(result.details.attached, false);
	const ranFor = Math.round((h.rt.jobs.get("mon-1")!.endedAt! - h.rt.jobs.get("mon-1")!.startedAt) / 1000);
	assert.equal(result.text, [
		`Job mon-1 (desc) already ended: exit 0 after ${ranFor}s. No watch was created.`,
		`Last lines of ${logs.stdout}:`,
		"done",
		`Last lines of ${logs.stderr} (tagged [stderr]):`,
		"[stderr] err",
	].join("\n"));
	await sleep(200);
	assert.equal(h.notices.length, noticesBefore, "no watch, so no notice");
	assert.match(h.rt.list().text, /watch ended\(deadline\)$/, "the watch status is unchanged");
});

test("AC (d): two running jobs → monitor_stop({ taskId: \"all\" }) → both process trees are gone and no final notice is sent", { timeout: 20_000 }, async () => {
	const h = harness();
	h.start("sleep 300 & sleep 300", { description: "tree one" });
	h.start("sleep 300 & sleep 300", { description: "tree two" });
	const pgid1 = h.rt.jobs.get("mon-1")!.pgid;
	const pgid2 = h.rt.jobs.get("mon-2")!.pgid;
	await sleep(200);
	assert.ok(groupAlive(pgid1) && groupAlive(pgid2));

	const result = h.rt.stop({ taskId: "all" });
	assert.equal(result.details.stopped.sort().join(), "mon-1,mon-2");
	assert.match(result.text, /^Stopped 2 monitors: mon-1, mon-2\. /);

	await Promise.all([waitGroupGone(pgid1), waitGroupGone(pgid2)]);
	await sleep(200);
	assert.equal(h.notices.length, 0, "no notice at all — a stop is silent");
	const ranFor = Math.round((h.rt.jobs.get("mon-1")!.endedAt! - h.rt.jobs.get("mon-1")!.startedAt) / 1000);
	assert.equal(h.rt.list().text, [
		`- mon-1 [bash] tree one — killed after ${ranFor}s, watch ended(stopped)`,
		`- mon-2 [bash] tree two — killed after ${ranFor}s, watch ended(stopped)`,
	].join("\n"));
	await waitFor(() => (h.rt.jobs.get("mon-1")!.exit ? true : undefined), "the kill to land");
	assert.deepEqual(h.rt.jobs.get("mon-1")!.exit, { code: null, signal: "SIGTERM" });
	assert.equal(h.rt.jobs.get("mon-1")!.state, "killed");
});

test("AC (e): persistent: true → no deadline notice when the (short, injected) default passes, and the job is alive", { timeout: 20_000 }, async () => {
	const h = harness({ defaultTimeoutMs: 300 });
	h.start("sleep 30", { persistent: true });
	const pgid = h.rt.jobs.get("mon-1")!.pgid;
	await sleep(800);
	assert.equal(h.notices.length, 0, `no deadline notice: ${JSON.stringify(h.notices.map((n) => n.text))}`);
	assert.equal(groupAlive(pgid), true);
	assert.equal(h.rt.jobs.get("mon-1")!.state, "running");
	assert.match(h.rt.list().text, /, watch attached$/);
	assert.deepEqual(h.rt.jobs.get("mon-1")!.policy, { timeoutMs: 0, persistent: true });

	h.rt.stop({ taskId: "mon-1" });
	await waitGroupGone(pgid, 2_000);
});

test("AC (f): a running job and an ended job → monitor_list lists the running one first, both with their watch status, the ended one with its exit", { timeout: 20_000 }, async () => {
	const h = harness();
	h.start("echo done", { description: "build" }); // mon-1, ends at once
	h.start("sleep 30", { description: "server" }); // mon-2, keeps running
	await waitFor(() => (h.rt.jobs.get("mon-1")!.state === "exited" ? true : undefined), "mon-1 to exit");
	const list = h.rt.list();
	assert.equal(list.text.split("\n").length, 2);
	assert.match(list.text, /^- mon-2 \[bash\] server — running \d+s, watch attached\n- mon-1 \[bash\] build — exit 0 after \d+s, watch ended\(exit\)$/);
	assert.equal(list.details.jobs[0].taskId, "mon-2");
	assert.equal(list.details.jobs[1].exit?.code, 0);
	assert.equal(list.details.watches.length, 0);
	h.rt.stop({ taskId: "all" });
});

test("D6: one watch per job — monitor_attach on a job with an active watch is refused and creates no second watch", { timeout: 20_000 }, async () => {
	const h = harness();
	h.start("sleep 30");
	const result = h.rt.attach({ taskId: "mon-1" });
	assert.equal(result.details.attached, false);
	assert.match(result.text, /^mon-1 \(desc\) already has an active watch — one watch per job\./);
	assert.equal(h.rt.watches.size, 1);
	h.rt.stop({ taskId: "all" });
});

test("monitor_attach: an unknown id is an error text; the job's last policy is restored when no policy parameter is given", { timeout: 20_000 }, async () => {
	const h = harness();
	const unknown = h.rt.attach({ taskId: "mon-9" });
	assert.equal(unknown.details.attached, false);
	assert.match(unknown.text, /^No job with taskId mon-9\./);

	h.start("sleep 30", { timeout_ms: 600 });
	await waitFor(() => h.finals()[0], "the deadline notice");
	assert.deepEqual(h.rt.jobs.get("mon-1")!.policy, { timeoutMs: 600, persistent: false });
	const restored = h.rt.attach({ taskId: "mon-1" }); // no policy parameters
	assert.equal(restored.details.attached, true);
	assert.equal(restored.details.policyRestored, true);
	assert.match(restored.text, /Watch ends in 1s unless the job exits first/);
	await waitFor(() => h.finals().length === 2, "the second deadline (restored policy)", 3_000);
	assert.equal(h.rt.jobs.get("mon-1")!.state, "running");
	h.rt.stop({ taskId: "all" });
});

test("monitor_stop: a detached job (watch ended, still running) is killed and its watch status left as it was; an ended job and an unknown id say so; \"all\" with nothing running is not an error", { timeout: 20_000 }, async () => {
	const h = harness();
	assert.match(h.rt.stop({ taskId: "all" }).text, /^Nothing to stop: no running monitors\./);
	h.start("sleep 30", { timeout_ms: 300 });
	await waitFor(() => h.finals()[0], "the deadline notice");
	const pgid = h.rt.jobs.get("mon-1")!.pgid;
	const stopped = h.rt.stop({ taskId: "mon-1" });
	assert.equal(stopped.details.stopped[0], "mon-1");
	assert.match(stopped.text, /^Stopped mon-1 \(desc\): its process group was signalled/);
	await waitGroupGone(pgid, 2_000);
	assert.equal(h.rt.jobs.get("mon-1")!.state, "killed");
	assert.equal(h.rt.jobs.get("mon-1")!.watch.status, "ended");

	const again = h.rt.stop({ taskId: "mon-1" });
	assert.equal(again.details.stopped.length, 0);
	assert.match(again.text, /^mon-1 \(desc\) already ended \(killed after \d+s\); nothing to stop\.$/);
	assert.match(h.rt.stop({ taskId: "mon-404" }).text, /^No running monitor with taskId mon-404\. Use monitor_list to see running watches\.$/);
	assert.equal(h.notices.filter((n) => n.isFinal).length, 1, "only the deadline notice was ever sent");
});

test("session shutdown kills every running job, watched or not, and sends no notice", { timeout: 20_000 }, async () => {
	const h = harness();
	h.start("sleep 30", { timeout_ms: 300 }); // will be detached at the deadline
	h.start("sleep 30"); // watched
	await waitFor(() => h.finals()[0], "the deadline notice");
	const pgidsHere = [1, 2].map((n) => h.rt.jobs.get(`mon-${n}`)!.pgid);
	const finalsBefore = h.finals().length;
	h.rt.shutdown();
	await Promise.all(pgidsHere.map((pgid) => waitGroupGone(pgid, 3_000)));
	await sleep(150);
	assert.equal(h.finals().length, finalsBefore, "no notice on shutdown");
	assert.equal(h.rt.watches.size, 0);
	assert.equal(h.rt.stop({ taskId: "all" }).details.stopped.length, 0, "nothing is running after shutdown");
});

test("spawn failure at the runtime level (log directory under a regular file → ENOTDIR) → no job record and no watch left; monitor_attach and monitor_stop answer, and the error notice is the only one", { timeout: 20_000 }, async () => {
	const file = join(mkdtempSync(join(tmpdir(), "pi-monitor-rt-")), "not-a-dir");
	dirs.push(join(file, ".."));
	writeFileSync(file, "");
	const h = harness({ logDirectory: join(file, "pi-monitor") });
	const started = h.start("sleep 600");
	assert.equal(started.details.taskId, "mon-1");
	assert.equal(h.rt.jobs.size, 0, "a job that could not be spawned gets no job record");

	// The failure is reported on the next tick (after the tool returned): the error notice, then the watch is forgotten.
	const error = await waitFor(() => h.finals()[0], "the error notice");
	assert.equal(error.reason, "error");
	assert.deepEqual(error.lines.map((l) => l.replace(/: .*$/, "")), ["[spawn error] ENOTDIR"]);
	assert.equal(h.rt.jobs.size, 0);
	assert.equal(h.rt.watches.size, 0, "nothing runs, nothing is watched");

	const attached = h.rt.attach({ taskId: "mon-1" });
	assert.equal(attached.details.attached, false);
	assert.match(attached.text, /^No job with taskId mon-1\./);
	const stopped = h.rt.stop({ taskId: "all" });
	assert.deepEqual(stopped.details, { stopped: [] });
	assert.match(stopped.text, /^Nothing to stop: no running monitors\.$/);
	assert.match(h.rt.list().text, /^No running monitors\.$/);
	assert.deepEqual(h.rt.lines(), []);

	await sleep(200);
	assert.deepEqual(h.finals(), [error], "no other notice: nothing was started, so nothing exited, got a watch or was stopped");
	assert.equal(h.rt.watches.size, 0);
});
