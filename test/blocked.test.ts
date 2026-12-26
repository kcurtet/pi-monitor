import assert from "node:assert/strict";
import test from "node:test";

import { feedLine, markerQuestion, notBlocked } from "../src/blocked.ts";

/**
 * The blocked protocol, pure: the marker line and the job flag it raises.
 * Detection works on the raw line of either log (the `[stderr] ` tag of the
 * notices is applied after it).
 */
test("marker: `::monitor-blocked:: <question>` at the start of a line captures the question; any other line is not a marker", () => {
	assert.equal(markerQuestion("::monitor-blocked:: Deploy to prod? [y/n]"), "Deploy to prod? [y/n]");
	assert.equal(markerQuestion("::monitor-blocked::"), "", "a bare marker is a marker with an empty question");
	assert.equal(markerQuestion("::monitor-blocked::\t  Spaced?  "), "Spaced?", "the whitespace around the question is not part of it");
	assert.equal(markerQuestion("noise ::monitor-blocked:: Q?"), undefined, "the marker must start the line");
	assert.equal(markerQuestion("x::monitor-blocked:: Q?"), undefined);
	assert.equal(markerQuestion("building…"), undefined);
	assert.equal(markerQuestion("[stderr] ::monitor-blocked:: Q?"), undefined, "the notice tag is not part of the protocol: detection runs on the raw line");
});

test("AC (b) pure: a marker raises the flag, any later line lowers it, a later marker raises it again with its question (once per silent period)", () => {
	const flag = notBlocked();
	assert.deepEqual(flag, { blocked: false, question: undefined });
	assert.equal(feedLine(flag, "building…"), undefined, "output is not a notice");
	assert.equal(feedLine(flag, "::monitor-blocked:: Deploy to prod? [y/n]"), "Deploy to prod? [y/n]", "the marker raises the flag and hands back the question");
	assert.deepEqual(flag, { blocked: true, question: "Deploy to prod? [y/n]" });
	assert.equal(feedLine(flag, "still working"), undefined, "output after the marker sends nothing");
	assert.deepEqual(flag, { blocked: false, question: undefined }, "…and lowers the flag");
	assert.equal(feedLine(flag, "::monitor-blocked:: Second question?"), "Second question?", "a later marker raises it again: a new notice");
	assert.deepEqual(flag, { blocked: true, question: "Second question?" });
});

test("pure flag: a blank line is a line like any other — it lowers the flag here; the runtime never feeds one (a blank line is not output, see test/runtime.test.ts)", () => {
	// The one definition: what counts as output is decided by the glue (`runtime.onJobLine` filters blank lines
	// before feeding); this module stays a pure function of the lines it is given.
	const flag = notBlocked();
	feedLine(flag, "::monitor-blocked:: Q?");
	assert.equal(feedLine(flag, ""), undefined);
	assert.deepEqual(flag, { blocked: false, question: undefined }, "a blank line lowers the pure flag");
});

test("a marker right after a marker is new output too: the flag goes up again with the latest question", () => {
	const flag = notBlocked();
	feedLine(flag, "::monitor-blocked:: First?");
	assert.equal(feedLine(flag, "::monitor-blocked:: Second?"), "Second?");
	assert.deepEqual(flag, { blocked: true, question: "Second?" });
});
