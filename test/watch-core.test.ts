import assert from "node:assert/strict";
import test from "node:test";

import { MAX_PENDING } from "../src/policy.ts";
import { WatchCore, type Notice } from "../src/watch-core.ts";

/**
 * The watch core's notice mechanics with short real timers: the events
 * notices (debounce + max-wait) and what `untilExit` suppresses. Delivery is
 * recorded; nothing here spawns a process.
 */
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function core(options: { flushMs: number; maxWaitMs?: number; untilExit?: boolean; onEnded?: () => void }) {
	const notices: Notice[] = [];
	const watch = new WatchCore({ id: "mon-1", description: "d", kind: "ws", ...options, deliver: (notice) => notices.push(notice) });
	return { watch, notices, events: () => notices.filter((n) => !n.isFinal && n.reason === undefined) };
}

test("AC (d) pure: untilExit — lines are buffered (for the final notice) but no events notice is ever scheduled; the final notice carries them", async () => {
	const { watch, notices, events } = core({ flushMs: 20, untilExit: true });
	watch.push("a");
	watch.push("b");
	await sleep(120);
	assert.deepEqual(events(), [], "no events notice while the watch is open");
	assert.equal(watch.pendingCount, 2, "the lines wait for the final notice");
	watch.push("c");
	watch.finalize("exited cleanly");
	assert.deepEqual(notices.map((n) => [n.isFinal, n.reason, n.lines]), [[true, "exited cleanly", ["a", "b", "c"]]], "one final notice with every line");
	await sleep(60);
	assert.equal(notices.length, 1, "nothing follows the final notice");
});

test("untilExit keeps the buffer's drop-oldest cap: a long output shrinks to the last lines for the exit notice", () => {
	const { watch } = core({ flushMs: 20, untilExit: true });
	for (let i = 1; i <= MAX_PENDING + 50; i++) watch.push(`line ${i}`);
	const lines = watch.events.drain();
	assert.equal(lines.length, MAX_PENDING);
	assert.equal(lines[0], "line 51");
	assert.equal(watch.stats.dropped, 50);
});

test("without untilExit the same pushes do produce events notices (the control)", async () => {
	const { watch, events } = core({ flushMs: 20 });
	watch.push("a");
	watch.push("b");
	await sleep(80);
	assert.deepEqual(events().map((n) => n.lines), [["a", "b"]]);
	watch.dispose();
});
