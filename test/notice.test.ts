import assert from "node:assert/strict";
import test from "node:test";

import {
	exitReason,
	formatEventBody,
	formatEventsNotice,
	formatFinalNotice,
	truncateLine,
} from "../src/notice.ts";
import { MAX_EVENTS_PER_NOTICE, MAX_LINE_LENGTH } from "../src/policy.ts";

const STARTED_AT = 1_700_000_000_000;
const seq = (from: number, count: number) => Array.from({ length: count }, (_, i) => `l${from + i}`);

test("truncateLine: lines up to 500 chars are kept as-is; longer ones are cut to 500 and get an ellipsis", () => {
	assert.equal(truncateLine("x".repeat(MAX_LINE_LENGTH)), "x".repeat(MAX_LINE_LENGTH));
	assert.equal(truncateLine("x".repeat(MAX_LINE_LENGTH + 1)), "x".repeat(MAX_LINE_LENGTH) + "…");
});

test("events notice: header, count, the lines themselves and the keep-working footer", () => {
	const text = formatEventsNotice("mon-1", "app errors", ["ERR boom", "[stderr] oops"], { eventCount: 2, dropped: 0 });
	assert.equal(
		text,
		[
			"[Monitor mon-1 — app errors] 2 new event(s) (total 2):",
			"ERR boom",
			"[stderr] oops",
			"Keep working on your current task; react to this only if the events require it.",
		].join("\n"),
	);
});

test("events notice: more than 15 lines shows the first 15 and summarises the rest", () => {
	const lines = seq(1, 20);
	const body = formatEventBody(lines, { eventCount: 20, dropped: 0 });
	const expected = [...seq(1, 15), "… (+5 more, total 20 events)"].join("\n");
	assert.equal(body, expected);

	const withDrops = formatEventBody(lines, { eventCount: 20, dropped: 7 });
	assert.equal(withDrops, [...seq(1, 15), "… (+5 more, total 20 events, 7 dropped (overflow))"].join("\n"));
});

test("events notice: long lines are truncated inside the notice", () => {
	const text = formatEventsNotice("mon-1", "d", ["y".repeat(600)], { eventCount: 1, dropped: 0 });
	assert.ok(text.includes("y".repeat(MAX_LINE_LENGTH) + "…\n"));
	assert.ok(!text.includes("y".repeat(MAX_LINE_LENGTH + 1)));
});

test("final notice (clean exit): reason, runtime, totals and last events", () => {
	const text = formatFinalNotice("mon-1", "build", ["done"], { eventCount: 3, dropped: 0 }, "exited cleanly", STARTED_AT, STARTED_AT + 4_400);
	assert.equal(
		text,
		"[Monitor mon-1 — build] Watch ended (exited cleanly) after 4s. Total events: 3. Last events:\ndone",
	);
	assert.ok(!text.includes("Deadline expired"), "only the timeout reason adds the re-arm hint");
});

test("final notice: dropped count is reported, and no lines renders as (no events)", () => {
	const text = formatFinalNotice("mon-2", "t", [], { eventCount: 3, dropped: 2 }, "exited cleanly", STARTED_AT, STARTED_AT);
	assert.equal(text, "[Monitor mon-2 — t] Watch ended (exited cleanly) after 0s. Total events: 3 (2 dropped). Last events:\n(no events)");
});

test("final notice (timeout): adds the deadline-expired re-arm hint", () => {
	const text = formatFinalNotice("mon-1", "tail", [], { eventCount: 0, dropped: 0 }, "timeout", STARTED_AT, STARTED_AT + 600_000);
	assert.equal(
		text,
		[
			"[Monitor mon-1 — tail] Watch ended (timeout) after 600s. Total events: 0. Last events:",
			"(no events)",
			"Deadline expired. Re-arm the watch (start a new Monitor with the same command) if you still need it.",
		].join("\n"),
	);
});

test("exitReason: code 0 is a clean exit, otherwise the signal or the code is named", () => {
	assert.equal(exitReason(0, null), "exited cleanly");
	assert.equal(exitReason(1, null), "exited (code 1)");
	assert.equal(exitReason(null, "SIGTERM"), "exited (SIGTERM)");
});
