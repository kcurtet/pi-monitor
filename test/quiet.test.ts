import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

import { formatFooter } from "../src/footer.ts";
import { groupAlive } from "../src/job.ts";
import { renderNotice, STALLED_HINT } from "../src/notice.ts";
import { logPaths } from "../src/paths.ts";
import { MonitorRuntime, type MonitorRuntimeOptions, type MonitorStartParams } from "../src/runtime.ts";
import type { Notice } from "../src/watch-core.ts";

/**
 * Quiet watches (ticket #7): `notifyOn`, `untilExit`, the debounce with a
 * max-wait and `stallMs`, on the Node-only runtime with real processes — the
 * same operations the tools call. Every process group created is recorded and
 * killed (SIGKILL, by pgid only — never by name) on teardown. Timing
 * assertions leave margins for a loaded machine.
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

/** Polls `probe` every 20 ms until it yields something other than `undefined`/`false` (both mean "not yet"). */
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
	at: number;
}

interface Harness {
	rt: MonitorRuntime;
	notices: Recorded[];
	dir: string;
	/** Notices that are neither final nor blocked/stalled: the `events` batches. */
	events(): Recorded[];
	finals(): Recorded[];
	stalled(): Recorded[];
	/** What `monitor` does, recording the job's pgid for teardown. */
	start(command: string, params?: Omit<MonitorStartParams, "command" | "description"> & { description?: string }): ReturnType<MonitorRuntime["start"]>;
	stopAll(): Promise<void>;
}

function harness(overrides: Partial<MonitorRuntimeOptions> = {}): Harness {
	const dir = mkdtempSync(join(tmpdir(), "pi-monitor-rt-"));
	dirs.push(dir);
	const notices: Recorded[] = [];
	const rt = new MonitorRuntime({
		deliver: (notice) => notices.push({ ...notice, at: Date.now(), text: renderNotice(notice.watch, notice.lines, notice.isFinal, notice.reason, { question: notice.question, silentMs: notice.silentMs }) }),
		logDirectory: dir,
		pollMs: 25,
		flushMs: 80,
		...overrides,
	});
	return {
		rt,
		notices,
		dir,
		events: () => notices.filter((n) => !n.isFinal && n.reason === undefined),
		finals: () => notices.filter((n) => n.isFinal),
		stalled: () => notices.filter((n) => n.reason === "stalled"),
		start: (command, params = {}) => {
			const result = rt.start({ command, description: params.description ?? "desc", ...params });
			const pgid = rt.jobs.get(result.details.taskId)?.pgid ?? 0;
			if (pgid > 0) pgids.push(pgid);
			return result;
		},
		stopAll: async () => {
			const running = rt.jobs.running();
			rt.stop({ taskId: "all" });
			await Promise.all(running.map((job) => waitFor(() => (groupAlive(job.pgid) ? undefined : true), `group ${job.pgid} to be gone`, 6_000)));
		},
	};
}

const stdoutLog = (h: Harness, id = "mon-1") => readFileSync(logPaths(h.dir, id).stdout, "utf8");

async function waitGone(h: Harness, id = "mon-1"): Promise<void> {
	const pgid = h.rt.jobs.get(id)!.pgid;
	await waitFor(() => (groupAlive(pgid) ? undefined : true), `group ${pgid} to be gone`, 6_000);
}

test("AC (a) quiet: notifyOn \"ERROR\" — 100 lines of which 3 match → one events notice carries the 3 lines; the log holds all 100", { timeout: 20_000 }, async () => {
	const h = harness({ flushMs: 400 });
	const started = h.start('for i in $(seq 1 100); do if [ "$i" = 7 ] || [ "$i" = 42 ] || [ "$i" = 99 ]; then echo "line $i ERROR failed"; else echo "line $i ok"; fi; done; sleep 30', { notifyOn: "ERROR", persistent: true, description: "build" });
	assert.equal(started.details.notifyOn, "ERROR");
	await waitFor(() => h.events()[0], "the events notice");
	await sleep(200);
	assert.equal(h.events().length, 1, "one notice for the burst");
	const notice = h.events()[0];
	assert.deepEqual(notice.lines, ["line 7 ERROR failed", "line 42 ERROR failed", "line 99 ERROR failed"], "only the matching lines are events");
	assert.ok(notice.text.includes("3 new event(s) (total 3)"), notice.text);
	assert.ok(notice.text.includes(`Full output: ${logPaths(h.dir, "mon-1").stdout} (stderr: ${logPaths(h.dir, "mon-1").stderr})`), "every notice names the log path");
	const file = stdoutLog(h).split("\n");
	assert.equal(file.length, 101, "all 100 lines on disk, plus the final newline");
	assert.equal(file[41], "line 42 ERROR failed", "the log is unfiltered: the matching lines are there too");
	assert.equal(file[40], "line 41 ok");
	assert.equal(file.filter((line) => line.includes("ok")).length, 97);
	assert.deepEqual(h.rt.jobs.get("mon-1")!.policy, { timeoutMs: 0, persistent: true, notifyOn: /ERROR/, untilExit: false, stallMs: 0 }, "the resolved policy is the job's last policy");
	await h.stopAll();
});

test("AC (a) quiet: notifyOn applies to stderr lines too, matched on the raw line — before the [stderr] tag (a pattern anchored at the start must still see the bare line); a non-matching marker still raises the blocked notice", { timeout: 20_000 }, async () => {
	const h = harness({ flushMs: 150 });
	// `^ERR` matches the raw stderr line `ERR from stderr`; it would NOT match the tagged `[stderr] ERR from stderr` — so this is red if the filter ran after tagging.
	h.start('echo "out fine"; echo "ERR from stderr" >&2; sleep 0.5; echo "::monitor-blocked:: Continue?"; sleep 30', { notifyOn: "^ERR", persistent: true });
	const blocked = await waitFor(() => h.notices.find((n) => n.reason === "blocked"), "the blocked notice");
	assert.equal(blocked.question, "Continue?");
	await waitFor(() => h.events()[0], "the events notice");
	await sleep(150);
	assert.deepEqual(h.events().flatMap((n) => n.lines), ["[stderr] ERR from stderr"], "the stderr line matched on its raw text and is tagged in the notice; the marker is not an event under this pattern");
	assert.equal(readFileSync(logPaths(h.dir, "mon-1").stdout, "utf8"), "out fine\n::monitor-blocked:: Continue?\n", "the log keeps everything");
	await h.stopAll();
});

test("AC (a) quiet error: an invalid notifyOn is a tool error before anything starts — no job, no watch, no process, no id consumed; the same on monitor_attach (the job's policy untouched)", { timeout: 20_000 }, async () => {
	const h = harness();
	assert.throws(() => h.start("sleep 30", { notifyOn: "(unclosed" }), /^Error: notifyOn must be a valid JavaScript regular expression/);
	assert.equal(h.rt.jobs.size, 0, "no job record");
	assert.equal(h.rt.watches.size, 0, "no watch");
	assert.deepEqual(h.rt.lines(), [], "nothing to list");
	await sleep(100);
	assert.equal(h.notices.length, 0, "no notice, no spawn error: nothing was started");

	h.start("sleep 30", { persistent: true }); // mon-1: the id of the failed call was not consumed
	assert.equal(h.rt.watches.size, 1);
	// The one-watch-per-job answer comes first, as before (an answer, not a throw); end that watch to reach the policy resolution.
	const refused = h.rt.attach({ taskId: "mon-1", notifyOn: "[" });
	assert.equal(refused.details.attached, false);
	assert.match(refused.text, /already has an active watch/);
	h.rt.watches.get("mon-1")!.core.dispose("deadline");
	await sleep(0);
	const before = h.rt.jobs.get("mon-1")!.policy;
	assert.throws(() => h.rt.attach({ taskId: "mon-1", notifyOn: "(" }), /^Error: notifyOn must be a valid JavaScript regular expression/);
	assert.throws(() => h.rt.attach({ taskId: "mon-1", notifyOn: "[a-" }), /notifyOn must be a valid/);
	assert.equal(h.rt.watches.size, 0, "no watch was created");
	assert.deepEqual(h.rt.jobs.get("mon-1")!.policy, before, "the stored policy is untouched");
	await h.stopAll();
});

test("monitor_attach takes notifyOn: only the new output's matching lines are delivered under the new policy, which becomes the job's last policy", { timeout: 20_000 }, async () => {
	const h = harness({ flushMs: 150 });
	h.start('echo "keep-1"; sleep 30', { persistent: true }); // the starting watch sees everything
	await waitFor(() => h.events()[0], "the first events notice");
	h.rt.watches.get("mon-1")!.core.dispose("deadline");
	await sleep(0);
	const attached = h.rt.attach({ taskId: "mon-1", notifyOn: "^keep", persistent: true });
	assert.equal(attached.details.attached, true);
	assert.match(attached.text, /Only lines matching \/\^keep\/ become events/);
	// The job prints a non-matching line after the attach: nothing is delivered for it.
	// (Output is produced by a second process into the same log: the job's group is untouched.)
	const { appendFileSync } = await import("node:fs");
	appendFileSync(logPaths(h.dir, "mon-1").stdout, "noise-1\n");
	await sleep(300);
	assert.equal(h.events().length, 1, "a non-matching line after the attach sends nothing");
	appendFileSync(logPaths(h.dir, "mon-1").stdout, "keep-2\n");
	const second = await waitFor(() => h.events()[1], "the matching line after the attach");
	assert.deepEqual(second.lines, ["keep-2"]);
	assert.equal(h.rt.jobs.get("mon-1")!.policy.notifyOn?.source, "^keep", "the job's last policy is the attach's");
	await h.stopAll();
});

test("AC (d) quiet: untilExit — lines arrive, no events notice is ever sent; on exit exactly one exit notice, carrying the last lines", { timeout: 20_000 }, async () => {
	const h = harness({ flushMs: 150 });
	const started = h.start('echo a; echo b; sleep 0.5; echo c', { untilExit: true, persistent: true });
	assert.equal(started.details.untilExit, true);
	assert.match(started.text, /not on each event \(untilExit\)/);
	await waitFor(() => h.finals()[0], "the exit notice", 5_000);
	await sleep(400);
	assert.equal(h.events().length, 0, `no events notice: ${JSON.stringify(h.notices.map((n) => n.text))}`);
	assert.deepEqual(h.notices.map((n) => [n.isFinal, n.reason, n.lines]), [[true, "exited cleanly", ["a", "b", "c"]]], "one exit notice with the job's lines as its last events");
	assert.ok(h.notices[0].text.includes("Total events: 3"), h.notices[0].text);
	assert.equal(stdoutLog(h), "a\nb\nc\n", "the log is untouched by the policy");
});

test("untilExit keeps delivering the blocked and the deadline notices (they always trigger a turn)", { timeout: 20_000 }, async () => {
	const h = harness({ flushMs: 150 });
	h.start('echo "::monitor-blocked:: Ship?"; sleep 30', { untilExit: true, timeout_ms: 600 });
	const blocked = await waitFor(() => h.notices.find((n) => n.reason === "blocked"), "the blocked notice");
	assert.equal(blocked.question, "Ship?");
	const deadline = await waitFor(() => h.finals()[0], "the deadline notice");
	assert.equal(deadline.reason, "deadline");
	await sleep(200);
	assert.equal(h.events().length, 0, "still no events notice");
	assert.deepEqual(h.notices.map((n) => n.reason), ["blocked", "deadline"]);
	await h.stopAll();
});

test("untilExit + notifyOn: only the matching lines are counted and carried by the exit notice; the rest never leaves the log", { timeout: 20_000 }, async () => {
	const h = harness({ flushMs: 150 });
	h.start('echo "keep 1"; echo drop; echo "keep 2"', { untilExit: true, notifyOn: "^keep" });
	const exit = await waitFor(() => h.finals()[0], "the exit notice", 5_000);
	assert.deepEqual(exit.lines, ["keep 1", "keep 2"]);
	assert.ok(exit.text.includes("Total events: 2"), exit.text);
	assert.equal(h.events().length, 0);
	assert.equal(stdoutLog(h), "keep 1\ndrop\nkeep 2\n");
});

test("AC (b) quiet: 50 lines 20 ms apart from a real job → exactly one events notice, 300 ms (scaled 2 s) after the last line", { timeout: 20_000 }, async () => {
	const h = harness({ flushMs: 300 });
	h.start('for i in $(seq 1 50); do echo "line $i"; sleep 0.02; done; sleep 30', { persistent: true });
	await waitFor(() => h.events()[0], "the events notice", 6_000);
	await sleep(500);
	assert.equal(h.events().length, 1, `one notice for the burst: ${JSON.stringify(h.events().map((n) => n.lines.length))}`);
	const notice = h.events()[0];
	assert.equal(notice.lines.length, 50, "the whole burst, in order");
	assert.equal(notice.lines[0], "line 1");
	assert.equal(notice.lines.at(-1), "line 50");
	const lastLineOnDisk = 50 * 20; // the 50th line is written ~1 s after the start (50 × sleep 0.02)
	const firstPoll = 25;
	const earliest = lastLineOnDisk + 300 - firstPoll - 60; // 300 ms of debounce after the last line reached the disk; the poll adds ≤ 25 ms
	assert.ok(notice.at - h.rt.watches.get("mon-1")!.core.startedAt >= earliest, `not before the debounce after the last line: ${notice.at - h.rt.watches.get("mon-1")!.core.startedAt} ms`);
	await h.stopAll();
});

test("AC (c) quiet: a real job printing a line every 100 ms with a 2 s debounce → the max-wait (700 ms, scaled 30 s) sends notices during the stream, not zero", { timeout: 20_000 }, async () => {
	const h = harness({ flushMs: 2_000, maxWaitMs: 700 });
	h.start('for i in $(seq 1 25); do echo "tick $i"; sleep 0.1; done; sleep 30', { persistent: true });
	// 2.5 s of output: the debounce (2 s) can never elapse between two lines; without the max-wait the first notice would come 2 s after the job went quiet.
	const during = await waitFor(() => (h.events().length >= 2 ? h.events().slice() : undefined), "two notices during the stream", 2_400);
	assert.ok(during[0].at - during[0].watch.startedAt >= 650, `the first one no earlier than the max-wait: ${during[0].at - during[0].watch.startedAt} ms`);
	assert.ok(during[1].at - during[0].at >= 600, `spaced by the max-wait: ${during[1].at - during[0].at} ms`);
	const rest = await waitFor(() => (h.events().flatMap((n) => n.lines).length === 25 ? h.events() : undefined), "the last line to be delivered", 4_000);
	assert.deepEqual(rest.flatMap((n) => n.lines), Array.from({ length: 25 }, (_, i) => `tick ${i + 1}`), "every line once, in order, over the notices");
	assert.ok(rest.length >= 3 && rest.length <= 5, `one notice per max-wait: ${rest.length}`);
	for (const n of rest) assert.ok(n.text.includes("Full output:"), "every notice names the log path");
	await sleep(300);
	assert.equal(h.events().length, rest.length, "nothing more once every line was delivered");
	await h.stopAll();
});

const jobState = (h: Harness, id = "mon-1") => h.rt.jobs.get(id)!;
/** The stalled flag as the runtime exposes it: the watch's (a policy), read through the footer source — the same the list and /monitors derive from. */
const stalledFlag = (h: Harness, id = "mon-1") => h.rt.footerJobs().find((job) => job.id === id)?.stalled ?? false;

test("AC (e) quiet: stallMs 1200 — a job silent for 1.2 s → one stalled notice, ⚠ in the footer, monitor_list says stalled, the job alive; output clears the flag; a later silence raises it again with a new notice", { timeout: 20_000 }, async () => {
	const h = harness({ flushMs: 150 });
	const started = h.start('echo start; sleep 3; echo resumed; sleep 30', { stallMs: 1_200, persistent: true, description: "build" });
	assert.equal(started.details.stallMs, 1_200);
	assert.match(started.text, /If the job prints nothing for 1s you get a stalled notice \(the job is never killed for it\)/);
	const stalledAt = waitFor(() => h.stalled()[0], "the stalled notice");
	await waitFor(() => h.events().find((n) => n.lines.includes("start")), "the start line as an ordinary event");
	const notice = await stalledAt;
	assert.equal(notice.isFinal, false, "not final: the watch goes on");
	assert.ok(notice.silentMs! >= 1_150, `at least stallMs of silence: ${notice.silentMs}`);
	const logs = logPaths(h.dir, "mon-1");
	assert.equal(notice.text, [`[Monitor mon-1 — build] Stalled: no output for ${Math.round(notice.silentMs! / 1000)}s.`, STALLED_HINT, `Full output: ${logs.stdout} (stderr: ${logs.stderr})`].join("\n"));
	const pgid = jobState(h).pgid;
	assert.equal(groupAlive(pgid), true, "a stall never kills the job");
	assert.equal(jobState(h).state, "running");
	assert.equal(stalledFlag(h), true, "the flag is on the job record");
	assert.equal(h.rt.footerJobs()[0].stalled, true);
	assert.match(formatFooter(h.rt.footerJobs(), Date.now())!.text, /⚠ mon-1 build \d+s/);
	assert.match(h.rt.list().text, /^- mon-1 \[bash\] build — running \d+s, stalled, watch attached$/);
	assert.equal(h.rt.list().details.jobs[0].stalled, true);
	await waitFor(() => (h.rt.watches.get("mon-1")!.core.startedAt > 0 && stalledFlag(h) ? true : undefined), "the flag", 100).catch(() => {});
	await sleep(600);
	assert.equal(h.stalled().length, 1, "one notice per silent period: nothing more while the silence lasts");
	assert.equal(groupAlive(pgid), true);

	// Output resumes at 3 s: the flag goes down with the line, the footer and the list follow.
	await waitFor(() => (stalledFlag(h) ? undefined : true), "the flag to clear with the new output", 4_000);
	assert.doesNotMatch(formatFooter(h.rt.footerJobs(), Date.now())!.text, /⚠/);
	assert.match(h.rt.list().text, /^- mon-1 \[bash\] build — running \d+s, watch attached$/);
	assert.equal(groupAlive(pgid), true);
	// The job is silent again after `resumed`: a new silent period raises the flag again, with a new notice.
	const second = await waitFor(() => h.stalled()[1], "a second stalled notice for the new silence", 4_000);
	assert.equal(second.isFinal, false);
	await waitFor(() => (stalledFlag(h) ? true : undefined), "the flag up again");
	await sleep(400);
	assert.equal(h.stalled().length, 2);
	await h.stopAll();
});

test("AC (f) quiet: no stallMs → a silent job raises nothing: no notice, no flag, the normal list line", { timeout: 20_000 }, async () => {
	const h = harness();
	h.start("sleep 30", { persistent: true });
	await sleep(1_500);
	assert.deepEqual(h.notices, []);
	assert.equal(stalledFlag(h), false);
	assert.match(h.rt.list().text, /^- mon-1 \[bash\] desc — running \d+s, watch attached$/);
	assert.doesNotMatch(formatFooter(h.rt.footerJobs(), Date.now())!.text, /⚠/);
	await h.stopAll();
});

test("stalled notices go out under untilExit and under notifyOn (always delivered); a non-matching line is output all the same and resets the silence", { timeout: 20_000 }, async () => {
	const h = harness({ flushMs: 150 });
	h.start("sleep 3; echo done", { untilExit: true, stallMs: 1_200 });
	const stalled = await waitFor(() => h.stalled()[0], "the stalled notice under untilExit");
	assert.ok(stalled.silentMs! >= 1_150);
	const exit = await waitFor(() => h.finals()[0], "the exit notice");
	assert.equal(exit.reason, "exited cleanly");
	assert.deepEqual(h.notices.map((n) => n.reason), ["stalled", "exited cleanly"], "no events notice");
	await waitGone(h);

	const h2 = harness({ flushMs: 150 });
	h2.start('echo "drop 1"; sleep 1; echo "drop 2"; sleep 30', { notifyOn: "^keep", stallMs: 1_500, persistent: true });
	await sleep(2_300); // 1.5 s after `drop 2` would be a stall if the non-matching lines did not count as output
	assert.deepEqual(h2.notices, [], "the two non-matching lines kept the job out of stall, and sent no events notice");
	const later = await waitFor(() => h2.stalled()[0], "the stalled notice once the silence is real", 2_500);
	assert.ok(later.silentMs! >= 1_450);
	assert.equal(h2.events().length, 0);
	await h2.stopAll();
});

test("stallMs with a deadline: the flag is the watch's — it goes up while the watch sees the silence and goes down with the watch at the deadline (footer, monitor_list and /monitors agree); no stalled notice afterwards", { timeout: 20_000 }, async () => {
	const h = harness();
	h.start("sleep 30", { timeout_ms: 2_000, stallMs: 1_200, description: "server" });
	const first = await waitFor(() => h.stalled()[0], "the stalled notice before the deadline");
	assert.equal(stalledFlag(h), true, "up while the watch sees the silence");
	assert.match(formatFooter(h.rt.footerJobs(), Date.now())!.text, /⚠ mon-1 server/);
	assert.match(h.rt.list().text, /^- mon-1 \[bash\] server — running \d+s, stalled, watch attached$/);
	assert.ok(h.rt.lines()[0].includes(", stalled, watch attached ·"), `/monitors says it too: ${h.rt.lines()[0]}`);
	const deadline = await waitFor(() => h.finals()[0], "the deadline notice");
	assert.equal(deadline.reason, "deadline");
	assert.equal(stalledFlag(h), false, "the flag went with the watch: nothing job-level remains");
	assert.doesNotMatch(formatFooter(h.rt.footerJobs(), Date.now())!.text, /⚠/);
	assert.match(h.rt.list().text, /^- mon-1 \[bash\] server — running \d+s, watch ended\(deadline\)$/, "no `stalled, watch ended(deadline)`");
	assert.ok(h.rt.lines()[0].includes(", watch ended(deadline) ·") && !h.rt.lines()[0].includes("stalled"), h.rt.lines()[0]);
	await sleep(1_500); // longer than stallMs
	assert.deepEqual(h.stalled(), [first], "no stalled notice once the deadline ended the watch: nobody is watching");
	assert.equal("stalled" in jobState(h), false, "nothing job-level: the record carries no stalled flag");
	await h.stopAll();
});

test("monitor_attach on a silent job starts a fresh stall window: not stalled at the attach, no notice for the silence before it, a stalled notice stallMs after the attach (measured from it) if the job stays silent; output clears, the next silence raises again", { timeout: 20_000 }, async () => {
	const h = harness();
	h.start("sleep 30", { timeout_ms: 2_000, stallMs: 1_200, description: "server" });
	await waitFor(() => h.stalled()[0], "the stalled notice of the first watch");
	await waitFor(() => h.finals()[0], "the deadline notice");
	assert.equal(stalledFlag(h), false);

	const restored = h.rt.attach({ taskId: "mon-1" }); // no policy parameter: the last policy (2 s deadline, stallMs 1200) is restored
	assert.equal(restored.details.attached, true);
	assert.equal(restored.details.stalled, false, "a fresh window: the job is not stalled at the attach");
	assert.equal(restored.details.stallMs, 1_200, "the restored policy keeps stallMs");
	assert.doesNotMatch(restored.text, /The job is stalled/, restored.text);
	const second = await waitFor(() => h.stalled()[1], "the stalled notice stallMs after the attach", 3_000);
	assert.ok(second.silentMs! >= 1_150 && second.silentMs! < 1_900, `measured from the attach, not from the job's whole silence: ${second.silentMs}`);
	assert.equal(stalledFlag(h), true);
	await waitFor(() => h.finals().length === 2, "the restored policy's deadline", 3_000); // 2 s after the attach
	assert.equal(stalledFlag(h), false, "and down again with that watch");

	h.rt.attach({ taskId: "mon-1", persistent: true, stallMs: 1_200 });
	assert.equal(stalledFlag(h), false);
	const third = await waitFor(() => h.stalled()[2], "a stalled notice again", 3_000);
	assert.equal(stalledFlag(h), true);
	const { appendFileSync } = await import("node:fs");
	appendFileSync(logPaths(h.dir, "mon-1").stdout, "heartbeat\n"); // output: the flag goes down…
	await waitFor(() => (stalledFlag(h) ? undefined : true), "the flag to clear");
	assert.match(h.rt.list().text, /^- mon-1 \[bash\] server — running \d+s, watch attached$/);
	assert.doesNotMatch(formatFooter(h.rt.footerJobs(), Date.now())!.text, /⚠/);
	await waitFor(() => h.notices.find((n) => !n.isFinal && n.reason === undefined && n.lines.includes("heartbeat")), "the line as an event");
	await waitFor(() => h.stalled()[3], "a new stalled notice for the new silence after the output", 4_000); // …and the new silence raises it again
	assert.equal(stalledFlag(h), true);
	await sleep(400);
	assert.equal(h.stalled().length, 4, "one notice per silence, per watch");
	await h.stopAll();
	assert.equal(stalledFlag(h), false, "gone with the watch the stop ended");
	assert.match(h.rt.list().text, /^- mon-1 \[bash\] server — killed after \d+s, watch ended\(stopped\)$/);
});

test("a stalled job that exits or is stopped is never listed as stalled; a blank line is not output (it does not end the silence)", { timeout: 20_000 }, async () => {
	const h = harness({ flushMs: 150 });
	h.start('echo start; sleep 0.3; echo; echo " "; sleep 1.5; echo bye', { stallMs: 1_200 }); // the blank lines come at 0.3 s; the stall would be due at 1.2 s if they counted
	await waitFor(() => h.stalled()[0], "the stalled notice despite the blank lines");
	const exit = await waitFor(() => h.finals()[0], "the exit notice");
	assert.equal(exit.reason, "exited cleanly");
	assert.equal(stalledFlag(h), false, "an ended job is never stalled");
	assert.match(h.rt.list().text, /^- mon-1 \[bash\] desc — exit 0 after \d+s, watch ended\(exit\)$/);
	await waitGone(h);

	const h2 = harness({ flushMs: 150 });
	h2.start("sleep 30", { stallMs: 1_200, persistent: true });
	await waitFor(() => h2.stalled()[0], "the stalled notice");
	assert.equal(stalledFlag(h2), true);
	await h2.stopAll();
	assert.equal(stalledFlag(h2), false, "a killed job is never stalled");
	assert.match(h2.rt.list().text, /^- mon-1 \[bash\] desc — killed after \d+s, watch ended\(stopped\)$/);
});

test("AC (a) quiet: the [stderr] tag is not part of the text notifyOn sees — a pattern anchored on the tag matches no line at all (neither stream); the log keeps both", { timeout: 20_000 }, async () => {
	const h = harness({ flushMs: 150 });
	h.start('echo "out line"; echo "err line" >&2; sleep 30', { notifyOn: "^\\[stderr\\]", persistent: true });
	await sleep(500); // past the debounce and the poll: a line would have been delivered by now
	assert.deepEqual(h.events(), [], `the tag is applied after the filter, so nothing matches: ${JSON.stringify(h.events().map((n) => n.lines))}`);
	assert.equal(stdoutLog(h), "out line\n", "the log is unfiltered");
	assert.equal(readFileSync(logPaths(h.dir, "mon-1").stderr, "utf8"), "err line\n", "the stderr log is unfiltered and untagged");
	await h.stopAll();
});
