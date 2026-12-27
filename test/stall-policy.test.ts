import assert from "node:assert/strict";
import test, { after } from "node:test";
import { formatFooter } from "../src/footer.ts";
import { STALLED_HINT } from "../src/notice.ts";
import { logPaths } from "../src/paths.ts";
import { harness, waitFor, sleep, waitGone, jobState, stalledFlag, teardown } from "./helpers.ts";

/**
 * `stallMs` as a watch policy: the stalled notice under `untilExit` / `notifyOn`, the flag going with its watch at the deadline, and the fresh window `monitor_attach` opens — real processes on the runtime.
 * No state is shared with the other quiet-watch files (each runs in its own process).
 */
after(teardown);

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

test("#24 AC (h): stallMs, a job that prints 24 lines then falls silent → the stalled notice is its own text, sent at once, unchanged; the exit notice still carries the tail (lines 10–24)", { timeout: 20_000 }, async () => {
	const h = harness({ flushMs: 150 });
	h.start('for i in $(seq 1 24); do echo "line $i"; done; sleep 1.5', { stallMs: 600 });
	const events = await waitFor(() => h.events()[0], "the events notice: first 15 + summary, as today");
	assert.equal(events.lines.length, 24);
	assert.ok(events.text.includes("… (+9 more, total 24 events)"), events.text);
	const stalled = await waitFor(() => h.stalled()[0], "the stalled notice");
	assert.equal(stalled.isFinal, false);
	assert.deepEqual(stalled.lines, []);
	assert.ok(stalled.silentMs! >= 550, `once the silence is stallMs: ${stalled.silentMs} ms`);
	assert.ok(stalled.text.startsWith("[Monitor mon-1 — desc] Stalled: no output for "), stalled.text);
	assert.ok(stalled.text.includes(STALLED_HINT) && stalled.text.includes(`Full output: ${logPaths(h.dir, "mon-1").stdout}`), stalled.text);
	const exit = await waitFor(() => h.finals()[0], "the exit notice", 5_000);
	assert.equal(exit.reason, "exited cleanly");
	assert.deepEqual(exit.lines, Array.from({ length: 15 }, (_, i) => `line ${i + 10}`), "the tail, although the lines were delivered as an event before the stall");
	assert.deepEqual(h.notices.map((n) => n.reason), [undefined, "stalled", "exited cleanly"], "the events notice, the stalled notice, the exit notice — in that order");
	await waitGone(h);
});

test("stallMs with a deadline: the flag is the watch's — it goes up while the watch sees the silence and goes down with the watch at the deadline (footer, monitor_list and /monitors agree); no stalled notice afterwards", { timeout: 20_000 }, async () => {
	const h = harness();
	h.start("sleep 30", { timeout_ms: 2_000, stallMs: 1_200, description: "server" });
	const first = await waitFor(() => h.stalled()[0], "the stalled notice before the deadline");
	assert.equal(stalledFlag(h), true, "up while the watch sees the silence");
	assert.match(formatFooter(h.rt.footerJobs().jobs, Date.now())!.text, /⚠ mon-1 server/);
	assert.match(h.rt.list().text, /^- mon-1 \[bash\] server — running \d+s, stalled, watch attached$/);
	assert.ok(h.rt.lines()[0].includes(", stalled, watch attached ·"), `/monitors says it too: ${h.rt.lines()[0]}`);
	const deadline = await waitFor(() => h.finals()[0], "the deadline notice");
	assert.equal(deadline.reason, "deadline");
	assert.equal(stalledFlag(h), false, "the flag went with the watch: nothing job-level remains");
	assert.doesNotMatch(formatFooter(h.rt.footerJobs().jobs, Date.now())!.text, /⚠/);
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
	assert.doesNotMatch(formatFooter(h.rt.footerJobs().jobs, Date.now())!.text, /⚠/);
	await waitFor(() => h.notices.find((n) => !n.isFinal && n.reason === undefined && n.lines.includes("heartbeat")), "the line as an event");
	await waitFor(() => h.stalled()[3], "a new stalled notice for the new silence after the output", 4_000); // …and the new silence raises it again
	assert.equal(stalledFlag(h), true);
	await sleep(400);
	assert.equal(h.stalled().length, 4, "one notice per silence, per watch");
	await h.stopAll();
	assert.equal(stalledFlag(h), false, "gone with the watch the stop ended");
	assert.match(h.rt.list().text, /^- mon-1 \[bash\] server — killed\(stopped\) after \d+s, watch ended\(stopped\)$/);
});

