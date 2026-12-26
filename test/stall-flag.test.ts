import assert from "node:assert/strict";
import test, { after } from "node:test";
import { formatFooter } from "../src/footer.ts";
import { groupAlive } from "../src/job.ts";
import { STALLED_HINT } from "../src/notice.ts";
import { logPaths } from "../src/paths.ts";
import { harness, waitFor, sleep, waitGone, jobState, stalledFlag, teardown } from "./helpers.ts";

/**
 * The stalled flag end to end on a real job (AC e: up, ⚠, cleared by output, raised again), an ended or stopped job never stalled, and nothing without `stallMs` (AC f).
 * No state is shared with the other quiet-watch files (each runs in its own process).
 */
after(teardown);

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
	assert.equal(stalledFlag(h), true, "the flag is the watch's (read here through the footer source)");
	assert.equal(h.rt.footerJobs().jobs[0].stalled, true);
	assert.match(formatFooter(h.rt.footerJobs().jobs, Date.now())!.text, /⚠ mon-1 build \d+s/);
	assert.match(h.rt.list().text, /^- mon-1 \[bash\] build — running \d+s, stalled, watch attached$/);
	assert.equal(h.rt.list().details.jobs[0].stalled, true);
	await waitFor(() => (h.rt.watches.get("mon-1")!.core.startedAt > 0 && stalledFlag(h) ? true : undefined), "the flag", 100).catch(() => {});
	await sleep(600);
	assert.equal(h.stalled().length, 1, "one notice per silent period: nothing more while the silence lasts");
	assert.equal(groupAlive(pgid), true);

	// Output resumes at 3 s: the flag goes down with the line, the footer and the list follow.
	await waitFor(() => (stalledFlag(h) ? undefined : true), "the flag to clear with the new output", 4_000);
	assert.doesNotMatch(formatFooter(h.rt.footerJobs().jobs, Date.now())!.text, /⚠/);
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
	assert.match(h2.rt.list().text, /^- mon-1 \[bash\] desc — killed\(stopped\) after \d+s, watch ended\(stopped\)$/);
});

test("AC (f) quiet: no stallMs → a silent job raises nothing: no notice, no flag, the normal list line", { timeout: 20_000 }, async () => {
	const h = harness();
	h.start("sleep 30", { persistent: true });
	await sleep(1_500);
	assert.deepEqual(h.notices, []);
	assert.equal(stalledFlag(h), false);
	assert.match(h.rt.list().text, /^- mon-1 \[bash\] desc — running \d+s, watch attached$/);
	assert.doesNotMatch(formatFooter(h.rt.footerJobs().jobs, Date.now())!.text, /⚠/);
	await h.stopAll();
});

