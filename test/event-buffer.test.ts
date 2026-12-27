import assert from "node:assert/strict";
import test from "node:test";

import { EventBuffer } from "../src/event-buffer.ts";
import { MAX_PENDING } from "../src/policy.ts";

test("EventBuffer: pushed lines are pending until drained; drain empties the buffer but keeps totals", () => {
	const buffer = new EventBuffer();
	assert.deepEqual(buffer.drain(), []);
	assert.equal(buffer.eventCount, 0);
	assert.equal(buffer.dropped, 0);

	buffer.push("a");
	buffer.push("b");
	assert.deepEqual(buffer.pending, ["a", "b"]);

	assert.deepEqual(buffer.drain(), ["a", "b"]);
	assert.deepEqual(buffer.pending, []);
	assert.equal(buffer.eventCount, 2, "draining must not reset the event total");
});

test("#25: EventBuffer — a recorded line is counted and joins the tail but never enters the buffer: pending stays empty and dropped stays 0 however many; drain() returns nothing and the tail survives it", () => {
	const buffer = new EventBuffer();
	for (let i = 1; i <= 300; i++) buffer.record(`line ${i}`);
	assert.deepEqual(buffer.pending, [], "nothing is buffered");
	assert.equal(buffer.dropped, 0, "nothing buffered, nothing dropped");
	assert.equal(buffer.eventCount, 300, "every line counted");
	const tail = Array.from({ length: 15 }, (_, i) => `line ${i + 286}`);
	assert.deepEqual(buffer.tailLines(), tail, "the tail is the last 15 recorded lines");
	assert.deepEqual(buffer.drain(), [], "nothing waits");
	assert.equal(buffer.eventCount, 300, "draining leaves the total alone");
	assert.deepEqual(buffer.tailLines(), tail, "draining leaves the tail alone");

	buffer.push("x", true);
	buffer.push("y"); // the two modes stay consistent on one buffer: pending and kept are untouched by record()
	assert.deepEqual(buffer.drain(), ["x", "y"], "a later pushed line waits as usual");
	assert.equal(buffer.dropped, 0);
	assert.equal(buffer.eventCount, 302);
	assert.deepEqual(buffer.tailLines(), [...tail.slice(2), "x", "y"], "the tail takes them in order");
});

test("EventBuffer: pending lines are capped (drop-oldest) and every dropped line is counted", () => {
	const buffer = new EventBuffer();
	const overflow = 3;
	const total = MAX_PENDING + overflow;
	for (let i = 1; i <= total; i++) buffer.push(`line ${i}`);

	assert.equal(buffer.pending.length, MAX_PENDING);
	assert.equal(buffer.pending[0], `line ${overflow + 1}`, "the oldest lines were dropped first");
	assert.equal(buffer.pending.at(-1), `line ${total}`, "the newest line is kept");
	assert.equal(buffer.dropped, overflow);
	assert.equal(buffer.eventCount, total, "dropped lines still count as events");
});

test("AC (c) pure: a kept line (a ::monitor-blocked:: marker) is never dropped by the overflow cap — the cap evicts the oldest ordinary line instead", () => {
	const buffer = new EventBuffer();
	for (let i = 1; i <= MAX_PENDING; i++) buffer.push(`line ${i}`); // full
	buffer.push("::monitor-blocked:: Deploy to prod? [y/n]", true);
	assert.equal(buffer.pending.length, MAX_PENDING, "the cap holds");
	assert.equal(buffer.pending[0], "line 2", "the oldest ordinary line went, not the marker");
	assert.equal(buffer.dropped, 1);

	for (let i = 1; i <= 50; i++) buffer.push(`after ${i}`);
	assert.equal(buffer.dropped, 51, "each overflow evicts one ordinary line");
	assert.equal(buffer.pending.length, MAX_PENDING);
	assert.ok(buffer.pending.includes("::monitor-blocked:: Deploy to prod? [y/n]"), "the marker survives the overflow");
	assert.equal(buffer.pending[0], "line 52");
	assert.equal(buffer.pending[148], "line 200");
	assert.equal(buffer.pending[149], "::monitor-blocked:: Deploy to prod? [y/n]", "the marker sits where it was pushed, after the surviving ordinary lines");
	assert.equal(buffer.pending[150], "after 1");
	assert.equal(buffer.eventCount, MAX_PENDING + 51);
	assert.deepEqual(buffer.drain().slice(149, 151), ["::monitor-blocked:: Deploy to prod? [y/n]", "after 1"], "drain still returns plain lines");

	assert.deepEqual(buffer.pending, []);
	assert.equal(buffer.dropped, 51, "a drained buffer starts over; totals are kept");
});

test("AC (c) pure: a kept line survives 200 newer ordinary lines — every overflow evicts an ordinary line (the oldest first), never the marker", () => {
	const buffer = new EventBuffer();
	const marker = "::monitor-blocked:: Deploy to prod? [y/n]";
	for (let i = 1; i <= 200; i++) buffer.push(`noise ${i}`);
	buffer.push(marker, true);
	for (let i = 1; i <= 200; i++) buffer.push(`after ${i}`); // newer than the marker, past the point where the oldest ordinary line is the marker's neighbour
	assert.equal(buffer.pending.length, 200, "the cap holds");
	assert.equal(buffer.dropped, 201, "one ordinary line per overflow");
	assert.equal(buffer.eventCount, 401);

	const drained = buffer.drain();
	assert.equal(drained.length, 200);
	assert.ok(drained.includes(marker), "the marker is in drain() after 200 newer lines");
	assert.equal(drained[0], marker, "every line older than the marker was a victim first");
	assert.deepEqual(drained.slice(1, 3), ["after 2", "after 3"], "then the oldest ordinary ones, in order");
	assert.equal(drained.at(-1), "after 200");
	assert.ok(!drained.some((line) => line.startsWith("noise ")), "the 200 noise lines went, then `after 1`: never the marker");
});

test("EventBuffer: when every pending line is kept the cap still holds — the oldest kept line goes", () => {
	const buffer = new EventBuffer();
	for (let i = 1; i <= MAX_PENDING + 1; i++) buffer.push(`kept ${i}`, true);
	assert.equal(buffer.pending.length, MAX_PENDING);
	assert.equal(buffer.pending[0], "kept 2");
	assert.equal(buffer.dropped, 1);
});
