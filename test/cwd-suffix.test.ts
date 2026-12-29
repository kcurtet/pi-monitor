import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import test, { after } from "node:test";

import { notBlocked } from "../src/blocked.ts";
import { formatDetachedJobs, formatJobEnded } from "../src/notice.ts";
import { groupAlive } from "../src/job.ts";
import { JobRegistry, type JobRecord } from "../src/jobs.ts";
import { logPaths } from "../src/paths.ts";
import { DEFAULT_TIMEOUT_MS } from "../src/policy.ts";
import { formatJobMonitorsLine, formatJobTail, formatMonitorList } from "../src/registry.ts";
import { formatAttachResult, formatStopped } from "../src/results.ts";
import { harness, teardown, waitFor, type Harness } from "./helpers.ts";
import type { MonitorRuntimeOptions } from "../src/runtime.ts";

/**
 * A job of another directory is named with its directory: ` · [dir]` at the
 * end of every listing line (monitor_list, /monitors, the detached-jobs
 * notice), `mon-N [dir]` in the stop and attach answers, and always
 * `cwd: <dir>` in the detail. The session's directory comes through the
 * runtime's `sessionCwd` seam; the job's is the recorded one. The helper and
 * the formatters are pure; the texts are then pinned on real processes with
 * two sessions over one registry, one pinned in `A`, its jobs recorded in `A`
 * and `B`.
 */
after(teardown);

const HOME = homedir();
const A = `${HOME}/dev/a`;
const B = `${HOME}/dev/b`;
const T0 = 1_700_000_000_000;
const esc = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function record(id: string, overrides: Partial<JobRecord> = {}): JobRecord {
	return {
		id,
		description: `job ${id}`,
		command: "sleep 30",
		cwd: B,
		pid: 100,
		pgid: 100,
		startedAt: T0,
		state: "running",
		exit: undefined,
		endedAt: undefined,
		logs: logPaths("/logs", id),
		policy: { timeoutMs: DEFAULT_TIMEOUT_MS, persistent: false, notifyOn: undefined, untilExit: false, stallMs: 0 },
		blocked: notBlocked(),
		watch: { status: "attached" },
		...overrides,
	};
}

/** A session over `dir`'s registry: its jobs are recorded in `cwd`, its own directory (the seam) is `sessionCwd`; `overrides` add seams (the clock). */
function sessionOver(dir: string, cwd: string, sessionCwd: string, overrides: Partial<MonitorRuntimeOptions> = {}): Harness {
	return { ...harness({ logDirectory: dir, cwd, sessionCwd: () => sessionCwd, ...overrides }), dir };
}

/**
 * Two sessions over one registry: A started mon-1 (`test`, of A), B started
 * mon-2 (`build`, of B); both run, each watched by its own session. B's clock
 * runs through the harness `now` seam: `stepB()` moves it 5 ms on, so that a
 * stamp B writes afterwards is strictly later than the one A already loaded
 * from disk. It matters because the registry merge keeps memory on a tie (a
 * strict `>`): B's start and B's shutdown are one synchronous stretch, and
 * without the step their two stamps of mon-2 can land in the same millisecond.
 */
function twoSessions(): { a: Harness; b: Harness; stepB: () => void } {
	const a = harness({ cwd: A, sessionCwd: () => A });
	a.start("sleep 30", { description: "test", persistent: true });
	let offset = 0;
	const b = sessionOver(a.dir, B, B, { now: () => Date.now() + offset });
	b.rt.reconcile();
	b.start("sleep 30", { description: "build", persistent: true });
	return { a, b, stepB: () => {
		offset += 5;
	} };
}

const gone = (h: Harness, id: string) => waitFor(() => (groupAlive(h.rt.jobs.get(id)!.pgid) ? undefined : true), `${id} gone`, 6_000);

test("AC (e) monitor_list and /monitors text: the line of a job of another directory ends with the suffix — on /monitors after the log paths; the session's own job has none; no session cwd given → today's lines; a record without cwd → none", () => {
	const jobs = new JobRegistry();
	const mine = record("mon-1", { description: "test", cwd: A });
	const other = record("mon-2", { description: "build", watch: { status: "ended", reason: "deadline" } });
	jobs.add(mine);
	jobs.add(other);
	const now = T0 + 5_000;
	assert.equal(formatMonitorList(jobs.list(), [], now, undefined, A), ["- mon-1 [bash] test — running 5s, watch attached", "- mon-2 [bash] build — running 5s, watch ended(deadline) · [~/dev/b]"].join("\n"));
	assert.equal(formatJobMonitorsLine(other, 3, now, false, A), `- mon-2 [bash] build — running 5s, watch ended(deadline) · 3 events · ${other.logs.stdout} · ${other.logs.stderr} · [~/dev/b]`);
	assert.equal(formatJobMonitorsLine(mine, 3, now, false, A), `- mon-1 [bash] test — running 5s, watch attached · 3 events · ${mine.logs.stdout} · ${mine.logs.stderr}`);
	assert.equal(formatMonitorList(jobs.list(), [], now), ["- mon-1 [bash] test — running 5s, watch attached", "- mon-2 [bash] build — running 5s, watch ended(deadline)"].join("\n"), "no session cwd: the lines of today");
	assert.equal(formatMonitorList([record("mon-3", { cwd: undefined })], [], now, undefined, A), "- mon-3 [bash] job mon-3 — running 5s, watch attached", "a record without cwd: no suffix");
});

test("AC (e) /monitors <id> text: the detail always says `cwd: <dir>` (`~`-abbreviated) under its header — for the session's own job too; a record without cwd says `unknown`", () => {
	const other = record("mon-2", { description: "build" });
	const mine = record("mon-1", { description: "test", cwd: A });
	assert.equal(formatJobTail(other, { stdout: ["a"], stderr: [] }, T0), `mon-2 (build) — running 0s · last 30 lines\ncwd: ~/dev/b\nLast lines of ${other.logs.stdout}:\na`);
	assert.equal(formatJobTail(mine, { stdout: [], stderr: [] }, T0), `mon-1 (test) — running 0s · last 30 lines\ncwd: ~/dev/a\n(no output yet)`);
	assert.equal(formatJobTail(record("mon-3", { description: "old", cwd: undefined }), { stdout: [], stderr: [] }, T0), "mon-3 (old) — running 0s · last 30 lines\ncwd: unknown\n(no output yet)");
});

test("AC (f) detached-jobs notice text: every job is listed; the lines of another directory's jobs end with the suffix, running and ended alike", () => {
	const mine = record("mon-1", { description: "test", cwd: A, ttlMs: 3_600_000 });
	const other = record("mon-2", { description: "build", ttlMs: 3_600_000 });
	const endedOther = record("mon-3", { description: "deploy", state: "exited", exit: { code: 0, signal: null }, endedAt: T0 + 4_000 });
	const lines = formatDetachedJobs([mine, other], [endedOther], T0 + 5_000, A)!.split("\n");
	assert.equal(lines[0], "[pi-monitor] 2 jobs from an earlier run of this session are still running, unwatched; 1 job ended since the last shutdown.");
	assert.equal(lines[2], '- mon-1 test — running 5s, expires in 59m 55s · monitor_attach({"taskId": "mon-1"}) to watch it again, monitor_stop to end it');
	assert.equal(lines[3], '- mon-2 build — running 5s, expires in 59m 55s · monitor_attach({"taskId": "mon-2"}) to watch it again, monitor_stop to end it · [~/dev/b]');
	assert.equal(lines[5], `- mon-3 deploy — exit 0 after 4s · logs: ${endedOther.logs.stdout} (stderr: ${endedOther.logs.stderr}); monitor_attach("mon-3") for its last lines · [~/dev/b]`);
	assert.equal(formatDetachedJobs([other], [], T0 + 5_000)!.split("\n")[2], '- mon-2 build — running 5s, expires in 59m 55s · monitor_attach({"taskId": "mon-2"}) to watch it again, monitor_stop to end it', "no session cwd: the notice of today");
});

test("AC (g) stop and attach texts: a job of another directory is named `mon-2 [~/dev/b]` in the single-stop, attach and ended-attach answers; the session's own job, or no session cwd → today's texts", () => {
	const policy = { timeoutMs: DEFAULT_TIMEOUT_MS, persistent: false, notifyOn: undefined, untilExit: false, stallMs: 0 };
	const stopped = "Stopped mon-2 (build): its process group was signalled (SIGTERM, SIGKILL after 5 s) and its watch ended without a notice.";
	assert.equal(formatStopped({ id: "mon-2", description: "build", kind: "job", cwd: B }, A), "Stopped mon-2 [~/dev/b] (build): its process group was signalled (SIGTERM, SIGKILL after 5 s) and its watch ended without a notice.");
	assert.equal(formatStopped({ id: "mon-2", description: "build", kind: "job", cwd: A }, A), stopped);
	assert.equal(formatStopped({ id: "mon-2", description: "build", kind: "job", cwd: B }), stopped, "no session cwd");
	const attached = formatAttachResult({ id: "mon-2", description: "build", policy, runningMs: 12_000 });
	assert.match(attached, /^Attached to job mon-2 \(build, running 12s\): /);
	assert.equal(formatAttachResult({ id: "mon-2", description: "build", policy, runningMs: 12_000, cwd: B }, A), attached.replace("Attached to job mon-2 (", "Attached to job mon-2 [~/dev/b] ("));
	assert.equal(formatAttachResult({ id: "mon-2", description: "build", policy, runningMs: 12_000, cwd: A }, A), attached);
	const ended = { id: "mon-2", description: "build", state: "killed", exit: undefined, startedAt: T0, endedAt: T0 + 5_000, logs: logPaths("/logs", "mon-2") } as const;
	const endedText = formatJobEnded(ended, { stdout: [], stderr: [] }, T0 + 10_000);
	assert.ok(endedText.startsWith("Job mon-2 (build) already ended: killed after 5s. No watch was created."), endedText);
	assert.ok(formatJobEnded({ ...ended, cwd: B }, { stdout: [], stderr: [] }, T0 + 10_000, A).startsWith("Job mon-2 [~/dev/b] (build) already ended: killed after 5s. No watch was created."));
	assert.equal(formatJobEnded({ ...ended, cwd: B }, { stdout: [], stderr: [] }, T0 + 10_000), endedText, "no session cwd");
});

test("AC (e): from the session in A, monitor_list and /monitors end the line of B's job with ` · [~/dev/b]` (on /monitors after the log paths) and leave A's job as it is; from B the suffix is on mon-1; /monitors <id> always says `cwd:`", { timeout: 20_000 }, async () => {
	const { a, b, stepB } = twoSessions();
	const list = a.rt.list().text.split("\n");
	assert.equal(list.length, 3, "two job lines, then the note a listing ends with when it holds a running job of another session");
	assert.match(list[0], /^- mon-1 \[bash\] test — running \d+s, watch attached$/, "the session's own job: no suffix");
	assert.match(list[1], /^- mon-2 \[bash\] build — running \d+s, watch attached · \[~\/dev\/b\]$/, "the job of B, as the session in A sees it");
	assert.match(list[2], /^A job of another pi session .*checked when listed/);
	const logs = (id: string) => `${esc(logPaths(a.dir, id).stdout)} · ${esc(logPaths(a.dir, id).stderr)}`;
	const lines = a.rt.lines();
	assert.match(lines[0], new RegExp(`^- mon-1 \\[bash\\] test — running \\d+s, watch attached · 0 events · ${logs("mon-1")}$`));
	assert.match(lines[1], new RegExp(`^- mon-2 \\[bash\\] build — running \\d+s, watch attached · 0 events · ${logs("mon-2")} · \\[~/dev/b\\]$`), "after the log paths");
	const fromB = b.rt.list().text.split("\n");
	// B's reconcile detached every loaded watch on disk: from B, A's job reads `ended(detached)` although A watches it (the status is the last writer's).
	assert.match(fromB[0], /^- mon-1 \[bash\] test — running \d+s, watch ended\(detached\) · \[~\/dev\/a\]$/);
	assert.match(fromB[1], /^- mon-2 \[bash\] build — running \d+s, watch attached$/);
	stepB(); // B's shutdown re-stamps mon-2: strictly later than the start stamp A already loaded, or A's refresh keeps its `attached` copy (a tie favours memory)
	b.rt.shutdown(); // B's watch detaches: on disk `watch ended(detached)`, the job goes on
	assert.match(a.rt.list().text.split("\n")[1], /^- mon-2 \[bash\] build — running \d+s, watch ended\(detached\) · \[~\/dev\/b\]$/);
	const detail = a.rt.detail("mon-2").text.split("\n");
	assert.match(detail[0], /^mon-2 \(build\) — running \d+s · last 30 lines$/);
	assert.equal(detail[1], "cwd: ~/dev/b");
	assert.equal(a.rt.detail("mon-1").text.split("\n")[1], "cwd: ~/dev/a", "the session's own job says where it runs too");
	assert.equal(b.rt.detail("mon-1").text.split("\n")[1], "cwd: ~/dev/a");
	a.rt.stop({ taskId: "all" });
	await gone(a, "mon-1");
	await gone(a, "mon-2");
});

test("AC (f) NUT-186: the detached-jobs notice of a session in A lists its own job only — the one B started is not announced to it (B's start heard nothing of A's either; both jobs are in every monitor_list, each with its directory); details keep bare ids", { timeout: 20_000 }, async () => {
	const first = harness({ cwd: A, sessionCwd: () => A, owner: () => ({ sessionId: "sess-a" }) });
	first.start("sleep 30", { description: "test", persistent: true });
	first.rt.shutdown();
	const second = sessionOver(first.dir, B, B, { owner: () => ({ sessionId: "sess-b" }) });
	assert.equal(second.rt.reconcile(), undefined, "B, a new session, is told nothing about A's job");
	second.start("sleep 30", { description: "build", persistent: true });
	second.rt.shutdown();
	const a = harness({ logDirectory: first.dir, sessionCwd: () => A, owner: () => ({ sessionId: "sess-a" }) }); // A, started again
	const notice = a.rt.reconcile()!;
	const lines = notice.text.split("\n");
	assert.equal(lines.length, 3);
	assert.equal(lines[0], "[pi-monitor] 1 job from an earlier run of this session is still running, unwatched; 0 jobs ended since the last shutdown.");
	assert.match(lines[2], /^- mon-1 test — running \d+s, expires in (23h 59m|24h 00m) · monitor_attach\(\{"taskId": "mon-1"\}\) to watch it again, monitor_stop to end it$/);
	assert.deepEqual(notice.details.running.map((job) => job.taskId), ["mon-1"], "B's job is not in A's notice");
	assert.match(a.rt.list().text.split("\n")[1], /^- mon-2 \[bash\] build — running \d+s, watch ended\(detached\) · \[~\/dev\/b\] · \[session sess-b\]$/, "but it is in A's monitor_list, with its directory and its owner");
	a.rt.stop({ taskId: "all" });
	await gone(a, "mon-1");
	await gone(a, "mon-2");
});

test("AC (g): monitor_stop all from A reads `Stopped 2 monitors: mon-1, mon-2 [~/dev/b]. Jobs killed (SIGTERM, SIGKILL after 5 s); watches ended without a notice.`, stops every job, and details.stopped keeps the bare ids", { timeout: 20_000 }, async () => {
	const { a } = twoSessions();
	const stopped = a.rt.stop({ taskId: "all" });
	assert.equal(stopped.text, "Stopped 2 monitors: mon-1, mon-2 [~/dev/b]. Jobs killed (SIGTERM, SIGKILL after 5 s); watches ended without a notice.");
	assert.deepEqual(stopped.details, { stopped: ["mon-1", "mon-2"] });
	await gone(a, "mon-1");
	await gone(a, "mon-2");
});

test("monitor_stop of B's job from A: `Stopped mon-2 [~/dev/b] (build): …`, then `mon-2 [~/dev/b] (build) already ended (…); nothing to stop.`; A's own job keeps today's text", { timeout: 20_000 }, async () => {
	const { a, b } = twoSessions();
	const stopped = a.rt.stop({ taskId: "mon-2" });
	assert.equal(stopped.text, "Stopped mon-2 [~/dev/b] (build): its process group was signalled (SIGTERM, SIGKILL after 5 s) and its watch ended without a notice.");
	assert.deepEqual(stopped.details, { stopped: ["mon-2"] });
	await gone(b, "mon-2");
	assert.match(a.rt.stop({ taskId: "mon-2" }).text, /^mon-2 \[~\/dev\/b\] \(build\) already ended \(killed\(stopped\) after \d+s\); nothing to stop\.$/);
	assert.equal(a.rt.stop({ taskId: "mon-1" }).text, "Stopped mon-1 (test): its process group was signalled (SIGTERM, SIGKILL after 5 s) and its watch ended without a notice.");
	await gone(a, "mon-1");
});

test("monitor_attach from A on B's job — attached, then `already has an active watch`, then once ended `already ended`: each names it `mon-2 [~/dev/b]`; from B, A's job is `mon-1 [~/dev/a]`; details.taskId stays bare", { timeout: 20_000 }, async () => {
	const { a, b } = twoSessions();
	const attached = a.rt.attach({ taskId: "mon-2" });
	assert.match(attached.text, /^Attached to job mon-2 \[~\/dev\/b\] \(build, running \d+s\): /);
	assert.equal(attached.details.taskId, "mon-2");
	assert.match(a.rt.attach({ taskId: "mon-2" }).text, /^mon-2 \[~\/dev\/b\] \(build\) already has an active watch — one watch per job\. /);
	assert.match(b.rt.attach({ taskId: "mon-1" }).text, /^Attached to job mon-1 \[~\/dev\/a\] \(test, running \d+s\): /);
	a.rt.stop({ taskId: "mon-2" });
	await gone(b, "mon-2");
	assert.match(a.rt.attach({ taskId: "mon-2" }).text, /^Job mon-2 \[~\/dev\/b\] \(build\) already ended: killed\(stopped\) after \d+s\. No watch was created\./);
	await a.stopAll();
});

test("AC (h) README: the shared-registry paragraph says a job of another directory carries its directory as a suffix; the README names no issue", () => {
	const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
	const paragraph = readme.split("\n").find((line) => line.startsWith("- **Two pi sessions share the registry.**"))!;
	assert.match(paragraph, /` · \[dir\]`/, "the suffix, as the listings show it");
	assert.match(paragraph, /`~`/, "the home directory abbreviated");
	assert.match(paragraph, /`cwd: <dir>`/, "the detail always says where the job runs");
	assert.doesNotMatch(readme, /#[0-9]+|issue [0-9]+/);
});
