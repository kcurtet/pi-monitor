import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

import { formatFooter } from "../src/footer.ts";
import { groupAlive } from "../src/job.ts";
import { BLOCKED_INSTRUCTION, renderNotice } from "../src/notice.ts";
import { logPaths } from "../src/paths.ts";
import { parse } from "../src/registry-file.ts";
import { resolveWatchPolicy } from "../src/policy.ts";
import { MonitorRuntime, type MonitorRuntimeOptions } from "../src/runtime.ts";
import { WatchCore, type Notice } from "../src/watch-core.ts";
import { notBlocked } from "../src/blocked.ts";
import type { BashWatch } from "../src/bash-watch.ts";

/**
 * The operations behind the tools (start, attach, stop, list, shutdown) on the
 * Node-only runtime, with real processes; the glue only maps `deliver` to
 * `pi.sendMessage`. Every process group created is recorded and killed
 * (SIGKILL, by pgid only — never by name) on teardown.
 */
const pgids: number[] = [];
const dirs: string[] = [];
/** Every runtime this file built: the teardown shuts them down before the kills and the removals, so a test that dies on an assertion before stopping its jobs leaves no runtime to write `jobs.json` back into a directory that was just removed. */
const runtimes: MonitorRuntime[] = [];
const track = (rt: MonitorRuntime) => {
	runtimes.push(rt);
	return rt;
};
after(() => {
	for (const rt of runtimes) {
		try {
			rt.shutdown();
		} catch {
			// a teardown never throws
		}
	}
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

/** Polls `probe` every 20 ms until it yields something other than `undefined`/`false` — both mean "not yet", so a boolean probe (`length === 2`) waits as intended. */
async function waitFor<T>(probe: () => T | undefined | false, what: string, timeoutMs = 10_000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = probe();
		if (value !== undefined && value !== false) return value;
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
	/** The blocked notices, in order. */
	blocked(): Recorded[];
	/** What `monitor` does, recording the job's pgid for teardown. */
	start(command: string, params?: { description?: string; timeout_ms?: number; persistent?: boolean }): ReturnType<MonitorRuntime["start"]>;
}

function harness(overrides: Partial<MonitorRuntimeOptions> = {}): Harness {
	const dir = mkdtempSync(join(tmpdir(), "pi-monitor-rt-"));
	dirs.push(dir);
	const notices: Recorded[] = [];
	const rt = track(new MonitorRuntime({
		deliver: (notice) => notices.push({ ...notice, text: renderNotice(notice.watch, notice.lines, notice.isFinal, notice.reason, { question: notice.question }) }),
		logDirectory: dir,
		pollMs: 25,
		flushMs: 80,
		...overrides,
	}));
	return {
		rt,
		notices,
		dir,
		finals: () => notices.filter((n) => n.isFinal),
		blocked: () => notices.filter((n) => n.reason === "blocked"),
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
	assert.match(started.text, /^Monitor started \(task mon-1, command, watch ends in 2s unless the job exits first — the job itself keeps running\)\. The job itself is killed after 24h 00m \(its TTL, ttl_ms\)\. Logs: .*mon-1\.stdout\.log \(stderr: .*mon-1\.stderr\.log\)\./);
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
		`- mon-1 [bash] tree one — killed(stopped) after ${ranFor}s, watch ended(stopped)`,
		`- mon-2 [bash] tree two — killed(stopped) after ${ranFor}s, watch ended(stopped)`,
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
	assert.deepEqual(h.rt.jobs.get("mon-1")!.policy, { timeoutMs: 0, persistent: true, notifyOn: undefined, untilExit: false, stallMs: 0 }, "no quiet parameter given → the defaults");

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
	assert.deepEqual(h.rt.jobs.get("mon-1")!.policy, { timeoutMs: 600, persistent: false, notifyOn: undefined, untilExit: false, stallMs: 0 });
	const restored = h.rt.attach({ taskId: "mon-1" }); // no policy parameters
	assert.equal(restored.details.attached, true);
	assert.equal(restored.details.policyRestored, true);
	assert.match(restored.text, /Watch ends in 1s unless the job exits first/);
	await waitFor(() => h.finals().length === 2, "the second deadline (restored policy)", 3_000);
	assert.equal(h.finals()[1].reason, "deadline", "the second deadline notice arrives under the restored policy");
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
	assert.match(again.text, /^mon-1 \(desc\) already ended \(killed\(stopped\) after \d+s\); nothing to stop\.$/);
	assert.match(h.rt.stop({ taskId: "mon-404" }).text, /^No running monitor with taskId mon-404\. Use monitor_list to see running watches\.$/);
	assert.equal(h.notices.filter((n) => n.isFinal).length, 1, "only the deadline notice was ever sent");
});

test("session shutdown detaches every watch, kills nothing and sends no notice: the jobs outlive the session and the registry records the shutdown (ticket #8 — the `&` orphan included, by design: the next session's reconcile or the TTL ends it)", { timeout: 20_000 }, async () => {
	const h = harness();
	h.start("sleep 30", { timeout_ms: 300 }); // will be detached at the deadline
	h.start("sleep 30"); // watched
	await waitFor(() => h.finals()[0], "the deadline notice");
	const pgidsHere = [1, 2].map((n) => h.rt.jobs.get(`mon-${n}`)!.pgid);
	const finalsBefore = h.finals().length;
	h.rt.shutdown();
	await sleep(150);
	assert.equal(h.finals().length, finalsBefore, "no notice on shutdown");
	assert.equal(h.rt.watches.size, 0);
	assert.deepEqual([1, 2].map((n) => h.rt.jobs.get(`mon-${n}`)!.watch), [{ status: "ended", reason: "deadline" }, { status: "ended", reason: "detached" }], "the attached watch ended detached (the other one had ended at its deadline before)");
	for (const pgid of pgidsHere) assert.equal(groupAlive(pgid), true, "no job is killed at shutdown");
	const onDisk = parse(readFileSync(join(h.dir, "jobs.json"), "utf8"))!;
	assert.equal(typeof onDisk.lastShutdownAt, "number");
	assert.deepEqual(onDisk.jobs.map((job) => job.state), ["running", "running"]);
	// The processes go on; this test ends them (teardown kills by pgid too).
	for (const pgid of pgidsHere) process.kill(-pgid, "SIGKILL");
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

const MARKER = "::monitor-blocked:: Deploy to prod? [y/n]";
const logsOf = (h: Harness) => logPaths(h.dir, "mon-1");

test("AC (a) blocked: a job prints ::monitor-blocked:: <question> → exactly one blocked notice with the question and the instruction, and the job keeps running", { timeout: 20_000 }, async () => {
	const h = harness();
	h.start(`echo "${MARKER}"; sleep 30`, { persistent: true });
	const notice = await waitFor(() => h.blocked()[0], "the blocked notice");
	await sleep(300);
	assert.equal(h.blocked().length, 1, "exactly one blocked notice");
	assert.equal(h.notices.filter((n) => n.isFinal).length, 0, "not a final notice");
	assert.equal(notice.question, "Deploy to prod? [y/n]");
	assert.equal(notice.isFinal, false);
	assert.deepEqual(notice.lines, [MARKER], "the marker line is the notice's line");
	assert.equal(
		notice.text,
		["[Monitor mon-1 — desc] Blocked: Deploy to prod? [y/n]", BLOCKED_INSTRUCTION, `Full output: ${logsOf(h).stdout} (stderr: ${logsOf(h).stderr})`, MARKER].join("\n"),
	);
	const pgid = h.rt.jobs.get("mon-1")!.pgid;
	assert.equal(groupAlive(pgid), true, "the job keeps running");
	assert.equal(h.rt.jobs.get("mon-1")!.state, "running");
	assert.equal(h.rt.watches.size, 1, "the watch stays attached");
	assert.equal(h.rt.list().text, "- mon-1 [bash] desc — running 0s, blocked: Deploy to prod? [y/n], watch attached");
	assert.equal(h.rt.list().details.jobs[0].blocked, true);
	assert.equal(h.rt.list().details.jobs[0].question, "Deploy to prod? [y/n]");

	h.rt.stop({ taskId: "all" });
	await waitGroupGone(pgid, 2_000);
	assert.match(h.rt.list().text, /^- mon-1 \[bash\] desc — killed\(stopped\) after \d+s, watch ended\(stopped\)$/, "a killed job is no longer blocked");
	assert.equal(h.blocked().length, 1);
});

test("AC (b) blocked: output after the marker lowers the flag; a later marker raises it again with a new notice (once per silent period)", { timeout: 20_000 }, async () => {
	const h = harness();
	h.start('echo "::monitor-blocked:: First?"; sleep 0.5; echo working; sleep 0.5; echo "::monitor-blocked:: Second?"; sleep 30', { persistent: true });
	const first = await waitFor(() => h.blocked()[0], "the first blocked notice");
	assert.equal(first.question, "First?");
	assert.match(h.rt.list().text, /, blocked: First\?, watch attached$/);

	await waitFor(() => (/, watch attached$/.test(h.rt.list().text) ? true : undefined), "the flag to go down with the new output", 3_000);
	assert.equal(h.blocked().length, 1, "output alone sends nothing");

	const second = await waitFor(() => h.blocked()[1], "the second blocked notice");
	assert.equal(second.question, "Second?", "a new notice with the new question");
	await sleep(300);
	assert.equal(h.blocked().length, 2, "one notice per silent period");
	assert.match(h.rt.list().text, /, blocked: Second\?, watch attached$/);
	const eventLines = h.notices.filter((n) => !n.isFinal && n.reason === undefined).flatMap((n) => n.lines);
	assert.ok(eventLines.includes("working"), "the lines between the markers are ordinary events");
	assert.ok(eventLines.filter((line) => line.startsWith("::monitor-blocked::")).length === 2, "the markers are events too");
	assert.equal(groupAlive(h.rt.jobs.get("mon-1")!.pgid), true);
	h.rt.stop({ taskId: "all" });
	await waitGroupGone(h.rt.jobs.get("mon-1")!.pgid, 2_000);
});

test("AC (c) blocked: 200 noisy lines, the marker, 200 more in one burst → the blocked notice carries the marker line and the question; the marker survives the events cap (an events notice flushed before the deadline); the deadline notice carries the tail without it", { timeout: 20_000 }, async () => {
	// The burst is flushed 300 ms after its last line, well before the 1.2 s deadline:
	// 201 overflows with the marker already in the buffer, i.e. through the real cap (200).
	const h = harness({ flushMs: 300 });
	h.start(`for i in $(seq 1 200); do echo "noise $i"; done; echo "${MARKER}"; for i in $(seq 1 200); do echo "after $i"; done; sleep 30`, { timeout_ms: 1_200 });
	const notice = await waitFor(() => h.blocked()[0], "the blocked notice");
	assert.equal(notice.question, "Deploy to prod? [y/n]");
	assert.deepEqual(notice.lines, [MARKER], "the marker line is present");
	assert.ok(notice.text.endsWith(`\n${MARKER}`), notice.text);

	const events = await waitFor(() => h.notices.find((n) => !n.isFinal && n.reason === undefined), "the events notice flushed before the deadline");
	assert.equal(events.lines.length, 200, "the pending buffer is capped at 200");
	assert.ok(events.lines.includes(MARKER), "the marker is in the notice after 200 newer lines");
	assert.equal(events.lines[0], MARKER, "every line older than the marker went first");
	assert.ok(!events.lines.some((line) => line.startsWith("noise ")), "the 200 noisy lines are what the cap dropped");
	assert.deepEqual(events.lines.slice(1, 3), ["after 2", "after 3"], "then the oldest ordinary line once no noise is left");
	assert.equal(events.lines.at(-1), "after 200");
	assert.ok(events.text.includes("… (+185 more, total 401 events, 201 dropped (overflow))"), events.text);

	const deadline = await waitFor(() => h.finals().find((n) => n.reason === "deadline"), "the deadline notice");
	assert.deepEqual(deadline.lines, Array.from({ length: 15 }, (_, i) => `after ${i + 186}`), "the final notice carries the tail: after 186 … after 200");
	assert.ok(deadline.text.includes("Total events: 401 (201 dropped). Last events:\nafter 186\n"), deadline.text);
	assert.ok(!deadline.text.includes("… (+"), `no summary line in a final notice: ${deadline.text}`);
	assert.ok(!deadline.lines.includes(MARKER), "a marker older than 15 lines is not in the tail: its own notice went out");
	assert.equal(groupAlive(h.rt.jobs.get("mon-1")!.pgid), true);
	h.rt.stop({ taskId: "all" });
	await waitGroupGone(h.rt.jobs.get("mon-1")!.pgid, 2_000);
});

test("#24 AC (d): the default policy, 20 lines, a deadline → the deadline notice carries lines 6–20; the job keeps running and monitor_attach delivers its new output as today", { timeout: 20_000 }, async () => {
	const h = harness();
	h.start('for i in $(seq 1 20); do echo "line $i"; done; sleep 0.8; echo late; sleep 30', { timeout_ms: 500 });
	const deadline = await waitFor(() => h.finals().find((n) => n.reason === "deadline"), "the deadline notice");
	assert.deepEqual(deadline.lines, Array.from({ length: 15 }, (_, i) => `line ${i + 6}`), "delivered as an event before or not");
	assert.match(deadline.text, /\] Watch ended \(deadline\) after \d+s\. Total events: 20\. Last events:\nline 6\n/, deadline.text);
	const pgid = h.rt.jobs.get("mon-1")!.pgid;
	assert.equal(groupAlive(pgid), true, "the job keeps running");
	const attached = h.rt.attach({ taskId: "mon-1" });
	assert.equal(attached.details.attached, true, "monitor_attach on it works as today");
	const late = await waitFor(() => h.notices.find((n) => !n.isFinal && n.lines.includes("late")), "the new output through the re-attached watch");
	assert.deepEqual(late.lines, ["late"]);
	h.rt.stop({ taskId: "all" });
	await waitGroupGone(pgid, 2_000);
});

test("AC (d) blocked: the marker printed while unwatched → monitor_attach reports the job as blocked with the question, and creates the watch", { timeout: 20_000 }, async () => {
	const h = harness();
	h.start('sleep 0.3; echo "::monitor-blocked:: Q1?"; sleep 30', { timeout_ms: 200 }); // the watch ends before the marker
	const deadline = await waitFor(() => h.finals()[0], "the deadline notice");
	assert.equal(deadline.reason, "deadline");
	const noticesBefore = h.notices.length;
	await waitFor(() => (h.rt.jobs.get("mon-1")!.blocked.blocked ? true : undefined), "the unwatched marker to be detected", 3_000);
	assert.equal(h.blocked().length, 0, "no blocked notice without a watch");
	assert.equal(h.rt.list().text, "- mon-1 [bash] desc — running 0s, blocked: Q1?, watch ended(deadline)");

	const result = h.rt.attach({ taskId: "mon-1", persistent: true }); // no deadline: nothing but a replay could deliver a notice
	assert.equal(result.details.attached, true);
	assert.equal(result.details.blocked, true);
	assert.equal(result.details.question, "Q1?");
	assert.match(result.text, /^Attached to job mon-1 \(desc, running \d+s\): /);
	assert.ok(
		result.text.endsWith(
			" The job is blocked: Q1?. Ask the user in chat; do not kill or re-run the job before the answer; once it arrives, monitor_stop it and re-run it with the answer, or have the user run the step.",
		),
		result.text,
	);
	assert.equal(h.rt.watches.size, 1, "a normal watch was created");
	assert.match(h.rt.list().text, /, blocked: Q1\?, watch attached$/);
	await sleep(300);
	assert.equal(h.notices.length, noticesBefore, "attaching replays nothing — no blocked notice either");
	h.rt.stop({ taskId: "all" });
	await waitGroupGone(h.rt.jobs.get("mon-1")!.pgid, 2_000);
});

test("AC (e) blocked: the marker on stderr is detected too; the notice's marker line is tagged [stderr], the log is not", { timeout: 20_000 }, async () => {
	const h = harness();
	h.start('echo "::monitor-blocked:: Q2?" >&2; sleep 30', { persistent: true });
	const notice = await waitFor(() => h.blocked()[0], "the blocked notice");
	assert.equal(notice.question, "Q2?");
	assert.deepEqual(notice.lines, ["[stderr] ::monitor-blocked:: Q2?"]);
	assert.ok(notice.text.endsWith("\n[stderr] ::monitor-blocked:: Q2?"), notice.text);
	assert.equal(readFileSync(logsOf(h).stderr, "utf8"), "::monitor-blocked:: Q2?\n", "the stderr log itself is untagged");
	assert.equal(readFileSync(logsOf(h).stdout, "utf8"), "");
	assert.equal(h.rt.jobs.get("mon-1")!.blocked.blocked, true);
	h.rt.stop({ taskId: "all" });
	await waitGroupGone(h.rt.jobs.get("mon-1")!.pgid, 2_000);
});

test("blocked: a marker read while the job exits is no blocked notice (the job is gone: its exit notice carries the line); a marker read at the deadline poll is one, then the deadline notice", { timeout: 20_000 }, async () => {
	const h = harness();
	h.start(`echo "${MARKER}"; exit 0`, { persistent: true });
	const exit = await waitFor(() => h.finals().find((n) => /^exited/.test(n.reason ?? "")), "the exit notice");
	await sleep(200);
	assert.equal(h.blocked().length, 0, `no blocked notice for a job that is gone: ${JSON.stringify(h.blocked().map((n) => n.text))}`);
	assert.deepEqual(exit.lines, [MARKER], "the marker is an ordinary last event");
	assert.match(h.rt.list().text, /^- mon-1 \[bash\] desc — exit 0 after \d+s, watch ended\(exit\)$/);

	const h2 = harness({ flushMs: 10_000 });
	h2.start('sleep 0.3; echo "::monitor-blocked:: Q3?"; sleep 30', { timeout_ms: 500 });
	const deadline2 = await waitFor(() => h2.finals()[0], "the second job's deadline notice");
	assert.equal(deadline2.reason, "deadline");
	assert.deepEqual(h2.blocked().map((n) => n.question), ["Q3?"], "the marker polled at the deadline raised the flag while the watch was still open");
	assert.match(h2.rt.list().text, /, blocked: Q3\?, watch ended\(deadline\)$/);
	h2.rt.stop({ taskId: "all" });
	await waitGroupGone(h2.rt.jobs.get("mon-1")!.pgid, 2_000);
});

test("blocked: a blank line after the marker is not output — the flag stays up until a real line comes (a blank line is no event, as in the watch)", { timeout: 20_000 }, async () => {
	const h = harness();
	h.start(`echo "::monitor-blocked:: Q4?"; echo; echo " "; sleep 1.5; echo working; sleep 30`, { persistent: true });
	await waitFor(() => h.blocked()[0], "the blocked notice");
	// The blank lines are read in the marker's own poll; ~1 s of polls follow before `working` (1.5 s in). Every one must see the flag up.
	const samples = new Set<boolean>();
	for (let i = 0; i < 25; i++) {
		samples.add(h.rt.jobs.get("mon-1")!.blocked.blocked);
		await sleep(40);
	}
	assert.deepEqual([...samples], [true], "a blank line does not lower the flag");
	assert.match(h.rt.list().text, /^- mon-1 \[bash\] desc — running \d+s, blocked: Q4\?, watch attached$/);
	assert.equal(h.blocked().length, 1);
	await waitFor(() => (/, watch attached$/.test(h.rt.list().text) ? true : undefined), "the flag to go down with the real line", 3_000);
	assert.equal(groupAlive(h.rt.jobs.get("mon-1")!.pgid), true);
	h.rt.stop({ taskId: "all" });
	await waitGroupGone(h.rt.jobs.get("mon-1")!.pgid, 2_000);
});

test("blocked: a marker printed while monitor_stop's SIGTERM is pending (the job ignores it; read before the SIGKILL) is no raise — a job being killed is never blocked", { timeout: 20_000 }, async () => {
	const h = harness({ escalateMs: 2_000 });
	h.start(`trap '' TERM; echo ready; sleep 0.5; echo "::monitor-blocked:: Q5?"; sleep 30`, { persistent: true });
	await waitFor(() => h.notices.find((n) => !n.isFinal && n.reason === undefined && n.lines.includes("ready")), "the ready event");
	const pgid = h.rt.jobs.get("mon-1")!.pgid;
	h.rt.stop({ taskId: "mon-1" });
	assert.match(h.rt.list().text, /^- mon-1 \[bash\] desc — killed\(stopped\) after \d+s, watch ended\(stopped\)$/);
	// The job ignores SIGTERM, prints the marker 0.5 s in and is SIGKILLed at 2 s: the line is read while the record says `killed`.
	await waitFor(() => (readFileSync(logsOf(h).stdout, "utf8").includes("::monitor-blocked:: Q5?") ? true : undefined), "the marker on disk", 3_000);
	await sleep(200);
	assert.equal(groupAlive(pgid), true, "the job is still dying, not gone");
	assert.equal(h.rt.jobs.get("mon-1")!.blocked.blocked, false, "a killed job does not raise its flag again");
	assert.match(h.rt.list().text, /^- mon-1 \[bash\] desc — killed\(stopped\) after \d+s, watch ended\(stopped\)$/, "no `blocked:` on a job being killed");
	assert.equal(h.blocked().length, 0, "no blocked notice");
	await waitGroupGone(pgid, 6_000);
	assert.equal(h.rt.jobs.get("mon-1")!.state, "killed");
});

test("AC (b) runtime: a started job is announced once (its record exists by then) and the footer source reports it — blocked while it prints the marker, killed after the stop; a job that never spawned is not announced", { timeout: 20_000 }, async () => {
	const announced: number[] = [];
	const h = harness({ onJobsChanged: () => announced.push(h.rt.jobs.size) });
	h.start('echo "::monitor-blocked:: Final?"; sleep 30', { description: "build", persistent: true });
	assert.deepEqual(announced, [1], "one announcement, after the record was added");
	await waitFor(() => (h.rt.jobs.get("mon-1")!.blocked.blocked ? true : undefined), "the flag");
	const source = h.rt.footerJobs();
	assert.deepEqual(source.jobs.map(({ id, description, state, blocked, stalled }) => ({ id, description, state, blocked, stalled })), [{ id: "mon-1", description: "build", state: "running", blocked: true, stalled: false }]);
	assert.equal(formatFooter(source.jobs, Date.now())!.text, "monitor 1 running · ⛔ mon-1 build 0s");
	h.rt.stop({ taskId: "all" });
	await waitGroupGone(h.rt.jobs.get("mon-1")!.pgid, 2_000);
	const after = h.rt.footerJobs();
	assert.equal(after.jobs[0].blocked, false);
	assert.equal(formatFooter(after.jobs, Date.now())!.text, "monitor 0 running · mon-1 build killed");
	assert.deepEqual(announced, [1], "a stop changes no job set");

	const file = join(mkdtempSync(join(tmpdir(), "pi-monitor-rt-")), "not-a-dir");
	dirs.push(join(file, ".."));
	writeFileSync(file, "");
	const announced2: number[] = [];
	const h2 = harness({ logDirectory: join(file, "pi-monitor"), onJobsChanged: () => announced2.push(h2.rt.jobs.size) });
	h2.start("sleep 600");
	await waitFor(() => h2.finals()[0], "the spawn error notice");
	assert.deepEqual(announced2, [], "no job record, nothing for the footer: no announcement");
});

test("AC (g): /monitors <id> → the job's last 30 log lines: cwd, then stdout first, stderr below with its tag when it has output", { timeout: 20_000 }, async () => {
	const h = harness({ cwd: "/proj/a" });
	h.start(`for i in $(seq 1 45); do echo "out $i"; done; for i in 1 2 3; do echo "err $i" >&2; done; echo done; sleep 30`, { description: "build", persistent: true });
	await waitFor(() => (readFileSync(logsOf(h).stdout, "utf8").endsWith("done\n") ? true : undefined), "the output on disk");
	const result = h.rt.detail("mon-1");
	assert.deepEqual(result.details, { taskId: "mon-1", found: true });
	const lines = result.text.split("\n");
	assert.equal(lines[0], "mon-1 (build) — running 0s · last 30 lines");
	assert.equal(lines[1], "cwd: /proj/a", "the detail always says where the job runs");
	assert.equal(lines[2], `Last lines of ${logsOf(h).stdout}:`);
	const out = lines.slice(3, 33);
	assert.equal(out.length, 30);
	assert.deepEqual([out[0], out[1], out.at(-1)], ["out 17", "out 18", "done"], "the last 30 lines: 46 were written (45 + done)");
	assert.deepEqual(lines.slice(33), [`Last lines of ${logsOf(h).stderr} (tagged [stderr]):`, "[stderr] err 1", "[stderr] err 2", "[stderr] err 3"]);
	assert.equal(lines.length, 37, "header, cwd, stdout label, 30 lines, stderr label, 3 lines");
	h.rt.stop({ taskId: "all" });
	await waitGroupGone(h.rt.jobs.get("mon-1")!.pgid, 2_000);
});

test("AC (g): /monitors <id> with no stderr output shows stdout only; a job with nothing on disk yet says so; an unknown id and a WebSocket watch answer, never throw", { timeout: 20_000 }, async () => {
	const h = harness({ cwd: "/proj/a" });
	h.start("echo hi; sleep 30", { persistent: true });
	await waitFor(() => (readFileSync(logsOf(h).stdout, "utf8") === "hi\n" ? true : undefined), "the line on disk");
	assert.equal(h.rt.detail("mon-1").text, `mon-1 (desc) — running 0s · last 30 lines\ncwd: /proj/a\nLast lines of ${logsOf(h).stdout}:\nhi`);
	h.rt.stop({ taskId: "all" });
	await waitGroupGone(h.rt.jobs.get("mon-1")!.pgid, 2_000);

	const h2 = harness({ cwd: "/proj/a" });
	h2.start("sleep 30", { persistent: true });
	await sleep(100);
	assert.equal(h2.rt.detail("mon-1").text, "mon-1 (desc) — running 0s · last 30 lines\ncwd: /proj/a\n(no output yet)");
	h2.rt.stop({ taskId: "all" });
	await waitGroupGone(h2.rt.jobs.get("mon-1")!.pgid, 2_000);

	const unknown = h2.rt.detail("mon-9");
	assert.deepEqual(unknown.details, { taskId: "mon-9", found: false });
	assert.equal(unknown.text, "No job with taskId mon-9. /monitors lists the jobs of the registry.");
	const ws = h2.rt.detail("mon-404");
	assert.equal(ws.details.found, false);
});

test("/monitors: each job line carries the events delivered by its watches (also once the watch ended) and both log paths; monitor_list's line is unchanged", { timeout: 20_000 }, async () => {
	const h = harness();
	h.start("echo a; echo b; sleep 30", { timeout_ms: 400 });
	await waitFor(() => h.notices.find((n) => !n.isFinal && n.lines.length === 2), "the events notice");
	const logs = logsOf(h);
	assert.equal(h.rt.lines()[0], `- mon-1 [bash] desc — running 0s, watch attached · 2 events · ${logs.stdout} · ${logs.stderr}`);
	assert.match(h.rt.list().text, /^- mon-1 \[bash\] desc — running \d+s, watch attached$/, "monitor_list keeps its line");
	await waitFor(() => h.finals().find((n) => n.reason === "deadline"), "the deadline notice");
	assert.equal(h.rt.lines()[0], `- mon-1 [bash] desc — running 0s, watch ended(deadline) · 2 events · ${logs.stdout} · ${logs.stderr}`, "the count outlives the watch");
	assert.equal(h.rt.eventsDelivered("mon-1"), 2);
	assert.equal(h.rt.eventsDelivered("mon-404"), 0);
	h.rt.stop({ taskId: "all" });
	await waitGroupGone(h.rt.jobs.get("mon-1")!.pgid, 2_000);
});

test("isStalled ignores a dead job even if its watch flag is up (pins the state guard): a killed record with a watch whose flag says stalled → no ⚠, no `stalled` on the list, details false", () => {
	const h = harness({ sessionCwd: () => "/tmp" }); // the session of the record built below: the footer shows a job of another directory only when touched
	const now = Date.now();
	// State built by hand (no process): the record says killed, a watch is still registered for it with its flag up — the state of the SIGTERM→SIGKILL window, or of a bug.
	// endedAt is `now` (taken after the runtime's boot): the footer shows outcomes since the boot, and this test reads the flag through the footer source.
	h.rt.jobs.add({ id: "mon-7", description: "dead", command: "sleep 30", cwd: "/tmp", pid: 1, pgid: 1, startedAt: now - 5_000, state: "killed", exit: { code: null, signal: "SIGTERM" }, endedAt: now, logs: logPaths(h.dir, "mon-7"), policy: resolveWatchPolicy({ stallMs: 1_000 }), blocked: notBlocked(), watch: { status: "attached" } });
	const core = new WatchCore({ id: "mon-7", description: "dead", kind: "bash", deliver: () => {} });
	h.rt.watches.add({ core, bash: { core, stalled: true } as unknown as BashWatch });
	assert.equal(h.rt.footerJobs().jobs.find((job) => job.id === "mon-7")!.stalled, false, "a dead job is never stalled, whatever its watch says");
	assert.doesNotMatch(formatFooter(h.rt.footerJobs().jobs, now)!.text, /⚠/);
	assert.doesNotMatch(h.rt.list().text, /stalled/, h.rt.list().text);
	assert.equal(h.rt.list().details.jobs.find((job) => job.taskId === "mon-7")!.stalled, false);
	core.dispose();
});
