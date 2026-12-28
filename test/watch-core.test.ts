import assert from "node:assert/strict";
import test from "node:test";

import { MAX_EVENTS_PER_NOTICE, MAX_PENDING } from "../src/policy.ts";
import { WatchCore, type Notice } from "../src/watch-core.ts";

/**
 * The watch core's notice mechanics with short real timers: the events
 * notices (debounce + max-wait) and what `untilExit` suppresses. Delivery is
 * recorded; nothing here spawns a process.
 */
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Timed extends Notice {
	/** When it was delivered (ms, as of the core's construction). */
	at: number;
}

function core(options: { flushMs: number; maxWaitMs?: number; untilExit?: boolean; onEnded?: () => void }) {
	const notices: Timed[] = [];
	const t0 = Date.now();
	const watch = new WatchCore({ id: "mon-1", description: "d", kind: "ws", ...options, deliver: (notice) => notices.push({ ...notice, at: Date.now() - t0 }) });
	return { watch, notices, events: () => notices.filter((n) => !n.isFinal && n.reason === undefined) };
}

test("AC (d) pure: untilExit — a line is counted and joins the tail, never the buffer (pendingCount stays 0); no events notice is ever scheduled; the final notice carries the tail", async () => {
	const { watch, notices, events } = core({ flushMs: 20, untilExit: true });
	watch.push("a");
	watch.push("b");
	await sleep(120);
	assert.deepEqual(events(), [], "no events notice while the watch is open");
	assert.equal(watch.pendingCount, 0, "nothing is buffered under untilExit (#25: the ring and the count only)");
	assert.equal(watch.stats.eventCount, 2, "every line counted all the same");
	assert.equal(watch.stats.dropped, 0, "nothing buffered, nothing dropped");
	watch.push("c");
	watch.finalize("exited cleanly");
	assert.deepEqual(notices.map((n) => [n.isFinal, n.reason, n.lines]), [[true, "exited cleanly", ["a", "b", "c"]]], "one final notice with every line");
	await sleep(60);
	assert.equal(notices.length, 1, "nothing follows the final notice");
});

const seq = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `line ${from + i}`);

test("AC (a) pure: 24 lines under untilExit → the final notice carries the last 15 (line 10 … line 24), in order, nothing dropped; and the tail holds for any length (MAX_PENDING + 50 lines → still the last 15: nothing is buffered, nothing overflowed)", () => {
	const { watch, notices } = core({ flushMs: 20, untilExit: true });
	for (let i = 1; i <= 24; i++) watch.push(`line ${i}`);
	watch.finalize("exited cleanly");
	assert.deepEqual(notices.map((n) => [n.isFinal, n.lines]), [[true, seq(10, 24)]], `one final notice, lines 10–24 (${MAX_EVENTS_PER_NOTICE} = the tail's size)`);

	const long = core({ flushMs: 20, untilExit: true });
	for (let i = 1; i <= MAX_PENDING + 50; i++) long.watch.push(`line ${i}`);
	long.watch.finalize("exited cleanly");
	assert.deepEqual(long.notices[0].lines, seq(MAX_PENDING + 36, MAX_PENDING + 50), "the tail is the last 15 lines, whatever the length");
	assert.equal(long.watch.stats.eventCount, MAX_PENDING + 50, "every line counted");
	assert.equal(long.watch.pendingCount, 0, "a quiet watch buffers nothing, however long the output (#25)");
	assert.equal(long.watch.stats.dropped, 0, "nothing was buffered, so nothing overflowed");
});

test("#25 pure: under untilExit every push leaves pendingCount at 0 and counts — eventCount === N and dropped 0 at each step, and an explicit flush() delivers nothing; under the default policy the same pushes fill the buffer under the 200-line cap (the oldest dropped, a kept line last — even when it is the oldest pending line); nothing left pending after the final notice under either policy", () => {
	const quiet = core({ flushMs: 20, untilExit: true });
	for (let i = 1; i <= 300; i++) {
		quiet.watch.push(`line ${i}`);
		assert.equal(quiet.watch.pendingCount, 0, `after push ${i}: nothing is buffered under untilExit`);
		assert.equal(quiet.watch.stats.eventCount, i, `after push ${i}: every line counted`);
		assert.equal(quiet.watch.stats.dropped, 0, `after push ${i}: nothing dropped`);
	}
	quiet.watch.flush(); // even called by hand: nothing is pending, so nothing goes out
	assert.equal(quiet.notices.length, 0, "no events notice, not even from an explicit flush");
	quiet.watch.finalize("exited cleanly");
	assert.deepEqual(quiet.notices.map((n) => [n.isFinal, n.lines]), [[true, seq(286, 300)]], "the final notice carries the tail: line 286 … line 300");
	assert.equal(quiet.watch.pendingCount, 0, "nothing left pending after the final notice (under untilExit nothing ever was)");

	const { watch, notices } = core({ flushMs: 20 }); // the default policy; the timers cannot fire during a synchronous loop
	const marker = "::monitor-blocked:: Deploy to prod? [y/n]";
	watch.push(marker, true); // first: the oldest pending line from the start, so a "victim = oldest" rule would evict it at the first overflow
	for (let i = 1; i <= 300; i++) {
		watch.push(`line ${i}`);
		assert.equal(watch.stats.eventCount, i + 1, `after push ${i}: counted (the marker before it too)`);
	}
	assert.equal(watch.pendingCount, MAX_PENDING, "the buffer holds the cap, not past it");
	assert.equal(watch.stats.dropped, 101, "each overflow evicts one line: the 101 overflows evicted line 1 … line 101");
	assert.equal(watch.events.pending[0], marker, "a kept line is never the victim, not even as the oldest pending line: still first");
	assert.equal(watch.events.pending[1], "line 102", "the oldest ordinary surviving line");
	assert.ok(watch.events.pending.includes(marker), "the marker is still pending");
	for (let i = 1; i <= 50; i++) watch.push(`after ${i}`);
	assert.equal(watch.pendingCount, MAX_PENDING, "the cap holds");
	assert.equal(watch.stats.dropped, 151, "each overflow evicts one line: 50 more, line 102 … line 151");
	assert.equal(watch.events.pending[0], marker, "a kept line is dropped last: it survives 151 overflows as the oldest pending line");
	assert.equal(watch.events.pending[1], "line 152", "the ordinary lines before the `after` ones went first");
	assert.equal(notices.length, 0, "nothing delivered yet: the debounce has not elapsed");
	watch.finalize("exited cleanly");
	assert.deepEqual(notices.map((n) => [n.isFinal, n.lines]), [[true, Array.from({ length: 15 }, (_, i) => `after ${i + 36}`)]], "the default policy's final notice: the tail, unchanged");
	assert.equal(watch.pendingCount, 0, "nothing left pending after the final notice: finalize drains the buffer");
});

test("AC (j) pure: fewer than 15 lines, none delivered before the end → the final notice carries them all, in order (as the drained buffer did); zero lines → none, which renders as `(no events)`", () => {
	const { watch, notices } = core({ flushMs: 20, untilExit: true });
	for (const line of ["a", "b", "c"]) watch.push(line);
	watch.finalize("exited cleanly");
	assert.deepEqual(notices.map((n) => n.lines), [["a", "b", "c"]]);
	const empty = core({ flushMs: 20 });
	empty.watch.finalize("deadline");
	assert.deepEqual(empty.notices.map((n) => [n.reason, n.lines]), [["deadline", []]]);
});

test("AC (c) pure: a line flushed as an event stays in the tail — the final notice carries it again with the lines that followed (the repeat is the contract); the tail is independent of the buffer", async () => {
	const { watch, notices, events } = core({ flushMs: 20 });
	watch.push("first");
	await sleep(60);
	assert.deepEqual(events().map((n) => n.lines), [["first"]], "delivered as an event: drained from the buffer");
	assert.equal(watch.pendingCount, 0);
	for (const line of ["b1", "b2", "b3", "b4"]) watch.push(line);
	watch.finalize("exited cleanly");
	assert.deepEqual(notices.at(-1)!.lines, ["first", "b1", "b2", "b3", "b4"], "the tail: delivered or not");
	assert.equal(notices.length, 2, "the events notice and the final one, nothing after it");
});

test("without untilExit the same pushes do produce events notices (the control)", async () => {
	const { watch, events } = core({ flushMs: 20 });
	watch.push("a");
	watch.push("b");
	await sleep(80);
	assert.deepEqual(events().map((n) => n.lines), [["a", "b"]]);
	watch.dispose();
});

/** Pushes `count` lines `everyMs` apart and returns when each was pushed (ms, relative to the first). */
async function stream(watch: WatchCore, count: number, everyMs: number): Promise<number[]> {
	const at: number[] = [];
	const t0 = Date.now();
	for (let i = 1; i <= count; i++) {
		watch.push(`line ${i}`);
		at.push(Date.now() - t0);
		if (i < count) await sleep(everyMs);
	}
	return at;
}

test("AC (b) pure: 50 lines 20 ms apart, debounce 300 ms → exactly one events notice, sent 300 ms after the LAST line (re-armed by every line)", async () => {
	const { watch, notices, events } = core({ flushMs: 300, maxWaitMs: 10_000 });
	const at = await stream(watch, 50, 20);
	const last = at.at(-1)!;
	assert.ok(last > 800, `the burst lasted ~1 s (${last} ms)`);
	await sleep(200);
	assert.deepEqual(events(), [], `nothing before the debounce elapsed after the last line (${last} ms)`);
	const notice = await waitForNotice(() => events().at(-1), 1_000);
	const delay = notice.at - last;
	assert.ok(delay >= 280, `not before the debounce: ${delay} ms after the last line`);
	assert.ok(delay < 650, `not much later either (loaded machine slack): ${delay} ms`);
	assert.equal(notice.lines.length, 50, "the whole burst in one notice");
	await sleep(400);
	assert.equal(events().length, 1, "exactly one notice for the burst");
	watch.dispose();
});

test("AC (c) pure: a line every 30 ms with a debounce longer than the gaps → the max-wait still sends a notice (not zero), about every maxWait; the tail follows the debounce", async () => {
	const { watch, events } = core({ flushMs: 200, maxWaitMs: 250 });
	const at = await stream(watch, 31, 30); // ~900 ms of continuous output; the debounce (200) never elapses between two lines
	const during = events().length;
	assert.ok(during >= 2, `at least two notices while the stream ran (max-wait), got ${during}`);
	assert.ok(events()[0].at - at[0] >= 235, `the first one no earlier than the max-wait: ${events()[0].at - at[0]} ms`);
	for (let i = 1; i < events().length; i++) assert.ok(events()[i].at - events()[i - 1].at >= 220, `no two notices closer than the max-wait (${events()[i].at - events()[i - 1].at} ms)`);
	// After the last line the remainder goes out on whichever timer comes first (a max-wait window already open, or the debounce): bounded, and then silence.
	const all = await waitForNotice(() => (events().flatMap((n) => n.lines).length === 31 ? events() : undefined), 1_500);
	assert.deepEqual(all.flatMap((n) => n.lines), Array.from({ length: 31 }, (_, i) => `line ${i + 1}`), "every line exactly once, in order, over the notices");
	assert.ok(all.length >= 3 && all.length <= 5, `one notice per max-wait: ${all.length}`);
	await sleep(350);
	assert.equal(events().length, all.length, "nothing more once every line was delivered");
	watch.dispose();
});

test("debounce: no notice after the watch ended — the pending lines go into the final notice, both timers are gone", async () => {
	const { watch, notices, events } = core({ flushMs: 50, maxWaitMs: 80 });
	watch.push("a");
	watch.finalize("exited cleanly");
	await sleep(200);
	assert.deepEqual(notices.map((n) => [n.isFinal, n.reason, n.lines]), [[true, "exited cleanly", ["a"]]], "one final notice with the line, no events notice after it");
	const disposed = core({ flushMs: 50, maxWaitMs: 80 });
	disposed.watch.push("a");
	disposed.watch.dispose();
	await sleep(200);
	assert.deepEqual(disposed.notices, [], "a disposed watch sends nothing");
});

async function waitForNotice<T>(probe: () => T | undefined | false, timeoutMs: number): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = probe();
		if (value !== undefined && value !== false) return value;
		if (Date.now() > deadline) throw new Error("timed out waiting for a notice");
		await sleep(10);
	}
}
