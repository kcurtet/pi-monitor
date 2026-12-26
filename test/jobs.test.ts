import assert from "node:assert/strict";
import test from "node:test";

import { feedLine, notBlocked } from "../src/blocked.ts";
import { JobRegistry, type JobRecord, watchEndReason } from "../src/jobs.ts";
import { DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS, resolveWatchPolicy } from "../src/policy.ts";
import { logPaths } from "../src/paths.ts";
import { formatJobMonitorsLine, formatJobTail, formatMonitorList, monitorListDetails } from "../src/registry.ts";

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
		logs: logPaths("/tmp/pi-monitor", id),
		policy: { timeoutMs: DEFAULT_TIMEOUT_MS, persistent: false, notifyOn: undefined, untilExit: false, stallMs: 0 },
		blocked: notBlocked(),
		watch: { status: "attached" },
		...overrides,
	};
}

test("job registry: a job is recorded when started, and its exit (code or signal, with endedAt) is recorded when the process ends — watch or not", () => {
	const jobs = new JobRegistry();
	jobs.add(record("mon-1"));
	assert.deepEqual(jobs.list().map((j) => j.id), ["mon-1"]);
	assert.equal(jobs.get("mon-1")?.state, "running");

	jobs.recordExit("mon-1", { code: 0, signal: null }, T0 + 3_000);
	const clean = jobs.get("mon-1")!;
	assert.equal(clean.state, "exited");
	assert.deepEqual(clean.exit, { code: 0, signal: null });
	assert.equal(clean.endedAt, T0 + 3_000);

	jobs.add(record("mon-2"));
	jobs.recordExit("mon-2", { code: null, signal: "SIGKILL" }, T0 + 5_000);
	assert.equal(jobs.get("mon-2")!.state, "exited");
	assert.deepEqual(jobs.get("mon-2")!.exit, { code: null, signal: "SIGKILL" });

	assert.equal(jobs.get("mon-9"), undefined, "unknown ids stay unknown");
	assert.doesNotThrow(() => jobs.recordExit("mon-9", { code: 0, signal: null }), "recording an unknown job is a no-op");
});

test("job registry: the watch deadline ends the watch only — the job stays running and can be attached again", () => {
	const jobs = new JobRegistry();
	jobs.add(record("mon-1"));
	jobs.watchEnded("mon-1", "deadline");
	const job = jobs.get("mon-1")!;
	assert.equal(job.state, "running");
	assert.equal(job.exit, undefined);
	assert.equal(job.endedAt, undefined);
	assert.deepEqual(job.watch, { status: "ended", reason: "deadline" });

	jobs.watchAttached("mon-1");
	assert.deepEqual(job.watch, { status: "attached" });
});

test("job registry: only monitor_stop kills — a killed job stays killed when the signal that ended it arrives", () => {
	const jobs = new JobRegistry();
	jobs.add(record("mon-1"));
	jobs.recordKilled("mon-1", T0 + 1_000);
	jobs.recordExit("mon-1", { code: null, signal: "SIGTERM" }, T0 + 1_050);
	const job = jobs.get("mon-1")!;
	assert.equal(job.state, "killed", "the exit must not turn a stopped job into an exited one");
	assert.equal(job.endedAt, T0 + 1_000, "ended when it was stopped");
	assert.deepEqual(job.exit, { code: null, signal: "SIGTERM" }, "how the kill landed is kept");
});

test("policy: persistent has no deadline; the default is 10 min and the maximum is 24 h", () => {
	assert.equal(DEFAULT_TIMEOUT_MS, 600_000);
	assert.equal(MAX_TIMEOUT_MS, 86_400_000);
	const plain = (timeoutMs: number, persistent = false) => ({ timeoutMs, persistent, notifyOn: undefined, untilExit: false, stallMs: 0 }); // no quiet parameter given
	assert.deepEqual(resolveWatchPolicy({}), plain(DEFAULT_TIMEOUT_MS));
	assert.deepEqual(resolveWatchPolicy({ persistent: true, timeout_ms: 5_000 }), plain(0, true));
	assert.deepEqual(resolveWatchPolicy({ timeout_ms: 5_000 }), plain(5_000));
	assert.equal(resolveWatchPolicy({ timeout_ms: MAX_TIMEOUT_MS * 2 }).timeoutMs, MAX_TIMEOUT_MS, "clamped to the maximum");
	assert.equal(resolveWatchPolicy({ timeout_ms: 2_000 }, { defaultMs: 500 }).timeoutMs, 2_000);
	assert.equal(resolveWatchPolicy({}, { defaultMs: 500 }).timeoutMs, 500, "the default is injectable (tests)");
});

test("job registry: list is running jobs first, then the ended ones in start order; ended jobs stay listed for the runtime", () => {
	const jobs = new JobRegistry();
	jobs.add(record("mon-1"));
	jobs.add(record("mon-2"));
	jobs.add(record("mon-3"));
	jobs.recordExit("mon-1", { code: 0, signal: null }, T0 + 1_000);
	jobs.recordKilled("mon-3", T0 + 2_000);
	assert.deepEqual(jobs.list().map((j) => j.id), ["mon-2", "mon-1", "mon-3"]);
	assert.deepEqual(jobs.running().map((j) => j.id), ["mon-2"]);
	jobs.clear();
	assert.equal(jobs.size, 0);
});

test("watch end reasons: an exit notice reason (`exited …`) is recorded as `exit`; every other reason is kept", () => {
	assert.equal(watchEndReason("exited cleanly"), "exit");
	assert.equal(watchEndReason("exited (code 1)"), "exit");
	assert.equal(watchEndReason("deadline"), "deadline");
	assert.equal(watchEndReason("stopped"), "stopped");
});

test("monitor_list text: running job first with its watch status, the ended job with its exit; ws watches as before; empty text unchanged", () => {
	const now = T0 + 40_000;
	const running = record("mon-2", { description: "ticker" });
	const ended = record("mon-1", { description: "build", state: "exited", exit: { code: 0, signal: null }, endedAt: T0 + 3_000, watch: { status: "ended", reason: "exit" } });
	const detached = record("mon-3", { description: "tail", watch: { status: "ended", reason: "deadline" } });
	const killed = record("mon-4", { description: "server", state: "killed", killReason: "stopped", exit: { code: null, signal: "SIGTERM" }, endedAt: T0 + 10_000, watch: { status: "ended", reason: "stopped" } });
	const signalled = record("mon-5", { description: "oom", state: "exited", exit: { code: null, signal: "SIGKILL" }, endedAt: T0 + 9_000, watch: { status: "ended", reason: "exit" } });
	const jobs = new JobRegistry();
	for (const job of [ended, killed, running, signalled, detached]) jobs.add(job);
	const listed = jobs.list();
	assert.deepEqual(listed.map((j) => j.id), ["mon-2", "mon-3", "mon-1", "mon-4", "mon-5"], "running first, then start order");
	assert.equal(formatMonitorList(listed, [], now), [
		"- mon-2 [bash] ticker — running 40s, watch attached",
		"- mon-3 [bash] tail — running 40s, watch ended(deadline)",
		"- mon-1 [bash] build — exit 0 after 3s, watch ended(exit)",
		"- mon-4 [bash] server — killed(stopped) after 10s, watch ended(stopped)",
		"- mon-5 [bash] oom — signal SIGKILL after 9s, watch ended(exit)",
	].join("\n"));
	assert.equal(formatMonitorList([], [], now), "No running monitors.");
	assert.deepEqual(monitorListDetails([ended], [], now), {
		jobs: [{ taskId: "mon-1", description: "build", kind: "bash", state: "exited", pid: 100, pgid: 100, exit: { code: 0, signal: null }, secondsRunning: 3, blocked: false, stalled: false, watch: "ended(exit)", logs: ended.logs }],
		watches: [],
	});
});

test("monitor_list text: a blocked job shows `blocked: <question>` on its line and in its details; output lowers it, the end of the job clears it", () => {
	const now = T0 + 12_000;
	const jobs = new JobRegistry();
	const job = record("mon-1", { description: "deploy" });
	jobs.add(job);
	assert.equal(formatMonitorList(jobs.list(), [], now), "- mon-1 [bash] deploy — running 12s, watch attached");
	assert.deepEqual(monitorListDetails(jobs.list(), [], now).jobs[0], {
		taskId: "mon-1", description: "deploy", kind: "bash", state: "running", pid: 100, pgid: 100, exit: null, secondsRunning: 12, watch: "attached", blocked: false, stalled: false, logs: job.logs,
	});

	assert.equal(feedLine(job.blocked, "::monitor-blocked:: Deploy to prod? [y/n]"), "Deploy to prod? [y/n]");
	assert.equal(formatMonitorList(jobs.list(), [], now), "- mon-1 [bash] deploy — running 12s, blocked: Deploy to prod? [y/n], watch attached");
	assert.deepEqual(monitorListDetails(jobs.list(), [], now).jobs[0], {
		taskId: "mon-1", description: "deploy", kind: "bash", state: "running", pid: 100, pgid: 100, exit: null, secondsRunning: 12, watch: "attached", blocked: true, stalled: false, question: "Deploy to prod? [y/n]", logs: job.logs,
	});

	feedLine(job.blocked, "deployed anyway");
	assert.equal(formatMonitorList(jobs.list(), [], now), "- mon-1 [bash] deploy — running 12s, watch attached", "output after the marker lowers the flag");

	feedLine(job.blocked, "::monitor-blocked:: Again?");
	jobs.watchEnded("mon-1", "deadline");
	assert.equal(formatMonitorList(jobs.list(), [], now), "- mon-1 [bash] deploy — running 12s, blocked: Again?, watch ended(deadline)", "the flag is the job's, not the watch's");
	jobs.recordKilled("mon-1", T0 + 13_000);
	assert.equal(formatMonitorList(jobs.list(), [], now), "- mon-1 [bash] deploy — killed(stopped) after 13s, watch ended(deadline)", "an ended job is never blocked");
	const details = monitorListDetails(jobs.list(), [], now).jobs[0];
	assert.equal(details.blocked, false);
	assert.equal("question" in details, false, "no question once the flag is down");
});

test("/monitors line: the monitor_list line plus the events delivered and both log paths; the tail text of a job (last N lines of each log, stderr tagged, only when it has output)", () => {
	const logs = logPaths("/tmp/pi-monitor", "mon-1");
	const running = record("mon-1", { description: "build", logs });
	assert.equal(formatJobMonitorsLine(running, 34, T0 + 12_000), `- mon-1 [bash] build — running 12s, watch attached · 34 events · ${logs.stdout} · ${logs.stderr}`);
	const tails = { stdout: ["a", "b"], stderr: ["e"] };
	assert.equal(
		formatJobTail(running, tails, T0 + 12_000),
		[`mon-1 (build) — running 12s · last 30 lines`, "cwd: /tmp", `Last lines of ${logs.stdout}:`, "a", "b", `Last lines of ${logs.stderr} (tagged [stderr]):`, "[stderr] e"].join("\n"),
	);
	assert.equal(formatJobTail(running, { stdout: [], stderr: [] }, T0), `mon-1 (build) — running 0s · last 30 lines\ncwd: /tmp\n(no output yet)`, "the detail always says where the job runs");
	assert.equal(formatJobTail(running, { stdout: [], stderr: ["e"] }, T0), `mon-1 (build) — running 0s · last 30 lines\ncwd: /tmp\nLast lines of ${logs.stdout}:\n(no output)\nLast lines of ${logs.stderr} (tagged [stderr]):\n[stderr] e`);
});

test("monitor_list text: a stalled job — the flag is the watch's, given to the text from outside (the runtime reads the active watch): `stalled` after the blocked question, in the details; absent by default", () => {
	const now = T0 + 12_000;
	const jobs = new JobRegistry();
	const job = record("mon-1", { description: "test" });
	jobs.add(job);
	assert.equal(formatMonitorList(jobs.list(), [], now), "- mon-1 [bash] test — running 12s, watch attached", "no stalled flag on the record, none without a watch");
	assert.equal(monitorListDetails(jobs.list(), [], now).jobs[0].stalled, false);
	const stalled = () => true;
	assert.equal(formatMonitorList(jobs.list(), [], now, stalled), "- mon-1 [bash] test — running 12s, stalled, watch attached");
	assert.equal(monitorListDetails(jobs.list(), [], now, stalled).jobs[0].stalled, true);
	feedLine(job.blocked, "::monitor-blocked:: Keep waiting?");
	assert.equal(formatMonitorList(jobs.list(), [], now, stalled), "- mon-1 [bash] test — running 12s, blocked: Keep waiting?, stalled, watch attached", "blocked first, as on the footer (⛔ over ⚠)");
	feedLine(job.blocked, "output");
	assert.equal(formatMonitorList(jobs.list(), [], now, stalled), "- mon-1 [bash] test — running 12s, stalled, watch attached", "the flags are independent: the blocked one went down with the output, the stalled one is the watch's to lower");
	assert.equal(formatMonitorList(jobs.list(), [], now, () => false), "- mon-1 [bash] test — running 12s, watch attached", "the watch ended → the runtime passes false");
	assert.equal(formatJobMonitorsLine(job, 3, now, true), "- mon-1 [bash] test — running 12s, stalled, watch attached · 3 events · " + job.logs.stdout + " · " + job.logs.stderr);
	jobs.recordKilled("mon-1", T0 + 13_000);
	assert.match(formatMonitorList(jobs.list(), [], now, () => true), /killed\(stopped\) after 13s, stalled, watch attached$/, "the text prints what it is given: the guard against an ended job is the runtime's (it passes false)");
	assert.equal("stalled" in job, false, "the record carries no stalled field");
});
