import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { after } from "node:test";
import { logPaths } from "../src/paths.ts";
import { harness, waitFor, sleep, stdoutLog, teardown } from "./helpers.ts";

/**
 * The quiet policy as a filter: `notifyOn` (AC a — stdout, stderr and the tag, invalid patterns, on monitor_attach), `untilExit` (AC d) and the debounce with its max-wait (AC b, AC c), real processes on the runtime.
 * No state is shared with the other quiet-watch files (each runs in its own process).
 */
after(teardown);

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
	const refusedStart = h.start("sleep 30", { notifyOn: "(unclosed" });
	assert.equal(refusedStart.isError, true, "a tool error result (isError) — since #16 an answer, not a throw");
	assert.match(refusedStart.text, /^notifyOn must be a valid JavaScript regular expression/);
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
	for (const bad of ["(", "[a-"]) {
		const refusedAgain = h.rt.attach({ taskId: "mon-1", notifyOn: bad });
		assert.equal(refusedAgain.isError, true, `attach with notifyOn ${JSON.stringify(bad)}: an error result`);
		assert.match(refusedAgain.text, /^notifyOn must be a valid JavaScript regular expression/);
	}
	assert.equal(h.rt.watches.size, 0, "no watch was created");
	assert.deepEqual(h.rt.jobs.get("mon-1")!.policy, before, "the stored policy is untouched");
	await h.stopAll();
});

test("#16: notifyOn \"/tick/\" is the pattern tick — the result text shows /tick/ (never /\\/tick\\//), six `tick N` lines are six events; the details and the job's policy carry the same regex", { timeout: 20_000 }, async () => {
	const h = harness({ flushMs: 150 });
	const started = h.start('for i in 1 2 3 4 5 6; do echo "tick $i"; done; sleep 30', { notifyOn: "/tick/", persistent: true, description: "smoke ticks" });
	assert.match(started.text, /Only lines matching \/tick\/ become events/, started.text);
	assert.equal(started.details.notifyOn, "tick");
	assert.deepEqual(h.rt.jobs.get("mon-1")!.policy.notifyOn, /tick/, "the job's last policy");
	const delivered = await waitFor(() => (h.events().flatMap((n) => n.lines).length >= 6 ? true : undefined), "six events", 1_500).catch(() => false);
	assert.equal(delivered, true, `six tick lines under notifyOn \"/tick/\" → six events: ${JSON.stringify(h.events().map((n) => n.lines))}`);
	await h.stopAll();
});

test("#16: notifyOn \"/tick/i\" — the flag is honoured (TICK is an event, tock is not); the text, the details and the policy all say /tick/i", { timeout: 20_000 }, async () => {
	const h = harness({ flushMs: 150 });
	const started = h.start('echo "TICK 1"; echo "tick 2"; echo "tock 3"; sleep 30', { notifyOn: "/tick/i", persistent: true });
	assert.match(started.text, /Only lines matching \/tick\/i become events/, started.text);
	assert.equal(started.details.notifyOn, "/tick/i");
	const delivered = await waitFor(() => (h.events().flatMap((n) => n.lines).length >= 2 ? true : undefined), "two events", 1_500).catch(() => false);
	assert.equal(delivered, true, `TICK 1 and tick 2 under notifyOn \"/tick/i\": ${JSON.stringify(h.events().map((n) => n.lines))}`);
	await sleep(200);
	assert.deepEqual(h.events().flatMap((n) => n.lines), ["TICK 1", "tick 2"], "tock is not an event");
	assert.equal(h.rt.jobs.get("mon-1")!.policy.notifyOn?.flags, "i", "the job's last policy keeps the flag");
	await h.stopAll();
});

test("#16: an invalid notifyOn ([, /(, /(/i — and a flag outside i m s) is an error result before anything starts: isError true, one line quoting the pattern and the regex error, no job, no watch, no id consumed; monitor_attach the same, the job's policy untouched", { timeout: 20_000 }, async () => {
	const h = harness();
	for (const bad of ["[", "/(/", "/(/i", "/tick/g"]) {
		const refused = h.start("sleep 30", { notifyOn: bad });
		assert.equal(refused.isError, true, `notifyOn ${JSON.stringify(bad)}: an error result, not a throw`);
		assert.ok(!refused.text.includes("\n"), `one line: ${refused.text}`);
		assert.ok(refused.text.includes(JSON.stringify(bad)), `quotes the pattern: ${refused.text}`);
		assert.match(refused.text, /Invalid regular expression|flags i, m, s/, `the regex error: ${refused.text}`);
		assert.equal(refused.details.taskId, undefined, "nothing was started, so there is no task");
	}
	assert.equal(h.rt.jobs.size, 0, "no job record");
	assert.equal(h.rt.watches.size, 0, "no watch");
	assert.deepEqual(h.rt.lines(), [], "nothing to list");
	await sleep(100);
	assert.equal(h.notices.length, 0, "no notice, no spawn error: nothing was started");
	h.start("sleep 30", { persistent: true }); // mon-1: the ids of the refused calls were not consumed
	assert.equal(h.rt.watches.size, 1);
	h.rt.watches.get("mon-1")!.core.dispose("deadline"); // end that watch to reach the policy resolution
	await sleep(0);
	const before = h.rt.jobs.get("mon-1")!.policy;
	const refused = h.rt.attach({ taskId: "mon-1", notifyOn: "/(/" });
	assert.equal(refused.isError, true, "an error result on monitor_attach too");
	assert.match(refused.text, /"\/\(\/".*Invalid regular expression/, refused.text);
	assert.equal(refused.details.attached, false);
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

test("AC (a) quiet: the [stderr] tag is not part of the text notifyOn sees — a pattern anchored on the tag matches no line at all (neither stream); the log keeps both", { timeout: 20_000 }, async () => {
	const h = harness({ flushMs: 150 });
	h.start('echo "out line"; echo "err line" >&2; sleep 30', { notifyOn: "^\\[stderr\\]", persistent: true });
	await sleep(500); // past the debounce and the poll: a line would have been delivered by now
	assert.deepEqual(h.events(), [], `the tag is applied after the filter, so nothing matches: ${JSON.stringify(h.events().map((n) => n.lines))}`);
	assert.equal(stdoutLog(h), "out line\n", "the log is unfiltered");
	assert.equal(readFileSync(logPaths(h.dir, "mon-1").stderr, "utf8"), "err line\n", "the stderr log is unfiltered and untagged");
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

