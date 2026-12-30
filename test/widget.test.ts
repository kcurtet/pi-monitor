import assert from "node:assert/strict";
import test from "node:test";

import { renderWidget, widgetWidth, WIDGET_DESCRIPTION_CHARS, WIDGET_ENDED_LINGER_MS, WIDGET_KEY } from "../src/widget.ts";
import type { WidgetJob } from "../src/widget.ts";

/**
 * The monitors widget (NUT-215): one line per job of the session, pure text
 * for `ctx.ui.setWidget`, built to a width so nothing wraps.
 */
const T0 = 1_700_000_000_000;
const S = 1000;

function job(id: string, overrides: Partial<WidgetJob> = {}): WidgetJob {
	return { id, description: `job ${id}`, state: "running", startedAt: T0, endedAt: undefined, lastLine: undefined, outcome: undefined, dropped: 0, ...overrides };
}

test("AC (a): two live jobs → two lines, each with id, description, state, age and the last event line", () => {
	const lines = renderWidget([job("mon-1", { description: "clock on builder A", lastLine: "tick 3" }), job("mon-2", { description: "tail server log", startedAt: T0 + 65 * S, lastLine: "GET /health 200" })], T0 + 80 * S, 80);
	assert.deepEqual(lines, ["● mon-1 clock on builder A · running 1m 20s · tick 3", "● mon-2 tail server log · running 15s · GET /health 200"]);
});

test("AC (a): no live job → no lines (no empty box)", () => {
	assert.deepEqual(renderWidget([], T0, 80), []);
	assert.deepEqual(renderWidget([job("mon-1", { state: "ended", endedAt: T0, outcome: "exit 0" })], T0 + WIDGET_ENDED_LINGER_MS + 1, 80), [], "an ended job past its linger is gone");
});

test("state: a running job with events reads running, one without an events watch reads quiet", () => {
	assert.deepEqual(renderWidget([job("mon-1", { state: "quiet" })], T0 + 5 * S, 80), ["● mon-1 job mon-1 · quiet 5s"]);
	assert.deepEqual(renderWidget([job("mon-1")], T0 + 5 * S, 80), ["● mon-1 job mon-1 · running 5s"]);
});

test("state: blocked and stalled read as such, blocked first, then stalled, then the rest", () => {
	const lines = renderWidget([job("mon-1"), job("mon-2", { state: "stalled" }), job("mon-3", { state: "blocked", startedAt: T0 + S })], T0, 80);
	assert.deepEqual(lines, ["● mon-3 job mon-3 · blocked 0s", "● mon-2 job mon-2 · stalled 0s", "● mon-1 job mon-1 · running 0s"]);
});

test("state: ended clean and ended failed — `ended` with the outcome and the age it ran for, kept for the linger so the settle is seen", () => {
	const at = T0 + 12 * S;
	assert.deepEqual(renderWidget([job("mon-1", { state: "ended", endedAt: at, outcome: "exit 0" })], at + S, 80), ["● mon-1 job mon-1 · ended exit 0 · ran 12s"]);
	assert.deepEqual(renderWidget([job("mon-2", { state: "ended", endedAt: at, outcome: "exit 1" })], at + WIDGET_ENDED_LINGER_MS, 80), ["● mon-2 job mon-2 · ended exit 1 · ran 12s"]);
});

test("AC (c): pi pads each widget line by one column a side, so at 80 terminal columns the content is built to 78 and nothing wraps — the description is cut with an ellipsis, the state never", () => {
	assert.equal(widgetWidth(80), 78, "pi's Text(line, paddingX = 1): columns − 2");
	assert.equal(widgetWidth(undefined), 78, "an unknown width is 80 columns, less the padding");
	const lines = renderWidget([job("mon-1", { description: "a very long description that goes on and on and on", lastLine: "x".repeat(200) })], T0 + 3 * S, widgetWidth(80));
	assert.equal(lines.length, 1);
	const [line] = lines;
	assert.ok(Array.from(line).length <= 78, `at most 78 columns of content, got ${Array.from(line).length}`);
	assert.match(line, /^● mon-1 a very long description… · running 3s · x+…$/);
	const description = /^● mon-1 (.+?) · running 3s/.exec(line)![1];
	assert.equal(Array.from(description).length, WIDGET_DESCRIPTION_CHARS, "the description is cut to its bound, the last character an ellipsis");
	assert.match(line, / · running 3s · /, "the state and the age are whole");
});

test("AC (c): a narrow width cuts the last line first, drops it when no room is left, and never cuts the state", () => {
	const narrow = renderWidget([job("mon-1", { description: "build", lastLine: "compiled 12 files" })], T0 + 3 * S, 31)[0];
	assert.equal(narrow, "● mon-1 build · running 3s · c…", "what is left after the state goes to the last line, cut with an ellipsis");
	assert.equal(renderWidget([job("mon-1", { description: "build", lastLine: "compiled" })], T0 + 3 * S, 28)[0], "● mon-1 build · running 3s", "no room for the last line: the segment is left out");
	const squeezed = renderWidget([job("mon-1", { description: "a description far too long for this", lastLine: "x" })], T0 + 3 * S, 26)[0];
	assert.equal(squeezed, "● mon-1 a de… · running 3s", "the description gives way to the state, never the other way round");
	assert.ok(Array.from(squeezed).length <= 26);
	for (const width of [8, 12, 20]) {
		const line = renderWidget([job("mon-1", { description: "build", lastLine: "x" })], T0 + 3 * S, width)[0];
		assert.ok(Array.from(line).length <= width, `${width} columns: at most ${width}, got ${Array.from(line).length}`);
	}
});

test("the notice budget is a counter: lines dropped by the overflow cap are one total on its own line, never a list", () => {
	const lines = renderWidget([job("mon-1", { lastLine: "tick", dropped: 3 }), job("mon-2", { dropped: 2 })], T0, 80);
	assert.deepEqual(lines, ["● mon-1 job mon-1 · running 0s · tick", "● mon-2 job mon-2 · running 0s", "+5 dropped (overflow)"]);
});

test("the widget's status key is one, fixed", () => {
	assert.equal(WIDGET_KEY, "pi-monitor-widget");
});
