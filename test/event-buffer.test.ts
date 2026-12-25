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
