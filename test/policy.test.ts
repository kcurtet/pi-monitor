import assert from "node:assert/strict";
import test from "node:test";

import {
	DEFAULT_TIMEOUT_MS,
	FLUSH_INTERVAL_MS,
	MAX_EVENTS_PER_NOTICE,
	MAX_LINE_LENGTH,
	MAX_PENDING,
	MAX_TIMEOUT_MS,
	MAX_WAIT_MS,
	isEventLine,
	resolveWatchPolicy,
} from "../src/policy.ts";

/** The resolved policy with no quiet parameters: the shape every assertion below spells out. */
const plain = (timeoutMs: number, persistent = false) => ({ timeoutMs, persistent, notifyOn: undefined, untilExit: false, stallMs: 0 });

test("policy constants: v0.1 values (they are baked into the tool description and notices) except the maximum deadline, 24 h since ticket #4", () => {
	assert.equal(DEFAULT_TIMEOUT_MS, 600_000);
	assert.equal(MAX_TIMEOUT_MS, 86_400_000);
	assert.equal(FLUSH_INTERVAL_MS, 2_000, "the debounce: 2 s after the last new line (D7)");
	assert.equal(MAX_WAIT_MS, 30_000, "the max-wait: at most 30 s after the first pending line (D7)");
	assert.equal(MAX_EVENTS_PER_NOTICE, 15);
	assert.equal(MAX_LINE_LENGTH, 500);
	assert.equal(MAX_PENDING, 200);
});

test("policy: a deadline of 0 or less is not a deadline — it falls back to the default (only reachable from the Node runtime; pi's schema enforces minimum 1000)", () => {
	for (const timeout_ms of [0, -5]) {
		assert.deepEqual(resolveWatchPolicy({ timeout_ms }), plain(DEFAULT_TIMEOUT_MS), `timeout_ms ${timeout_ms}: the default, never a resolved deadline of ${timeout_ms}`);
		assert.equal(resolveWatchPolicy({ timeout_ms }, { defaultMs: 500 }).timeoutMs, 500, `timeout_ms ${timeout_ms}: the injected default`);
	}
	assert.deepEqual(resolveWatchPolicy({ timeout_ms: 0, persistent: true }), plain(0, true), "persistent still wins, and is the only resolved policy with no deadline");
});

test("AC (a) pure: notifyOn is a case-sensitive JavaScript regular expression (no flags); only matching lines are events; untilExit is opt-in and stallMs off unless given (> 0)", () => {
	const policy = resolveWatchPolicy({ notifyOn: "ERROR" });
	assert.ok(policy.notifyOn instanceof RegExp);
	assert.equal(policy.notifyOn.source, "ERROR");
	assert.equal(policy.notifyOn.flags, "", "case-sensitive: no flags are added");
	assert.equal(isEventLine(policy, "ERROR: disk full"), true);
	assert.equal(isEventLine(policy, "2026-12-26 ERROR boot failed"), true, "the pattern may match anywhere in the line, like a JS regex");
	assert.equal(isEventLine(policy, "error: lower case"), false);
	assert.equal(isEventLine(policy, "info: fine"), false);
	assert.equal(policy.untilExit, false, "opt-in");
	assert.equal(policy.stallMs, 0, "off by default (D3)");
	assert.equal(resolveWatchPolicy({}).notifyOn, undefined, "no pattern → every line is an event");
	assert.equal(isEventLine(resolveWatchPolicy({}), "anything at all"), true);
	assert.equal(resolveWatchPolicy({ untilExit: true }).untilExit, true);
	assert.equal(resolveWatchPolicy({ untilExit: false }).untilExit, false);
	assert.equal(resolveWatchPolicy({ stallMs: 5000 }).stallMs, 5000);
	assert.equal(resolveWatchPolicy({ stallMs: 0 }).stallMs, 0, "0 is off");
	assert.equal(resolveWatchPolicy({ stallMs: -5 }).stallMs, 0, "≤ 0 is off, like a deadline of 0");
	assert.deepEqual(resolveWatchPolicy({ persistent: true, notifyOn: "^E", stallMs: 2_000 }), { timeoutMs: 0, persistent: true, notifyOn: /^E/, untilExit: false, stallMs: 2_000 }, "persistent keeps the quiet parameters");
});

test("AC (a) error: an invalid notifyOn is rejected with a plain Error naming the parameter — nothing can start with it", () => {
	for (const bad of ["(", "[a-", "*x", "\\"]) {
		assert.throws(() => resolveWatchPolicy({ notifyOn: bad }), (err: unknown) => err instanceof Error && /^notifyOn must be a valid JavaScript regular expression/.test(err.message), `notifyOn ${JSON.stringify(bad)}`);
	}
});

test("notifyOn \"\" is no filter: an empty pattern resolves to undefined (no RegExp, no sentence, no details field) — not a regex that matches everything", () => {
	const policy = resolveWatchPolicy({ notifyOn: "" });
	assert.equal(policy.notifyOn, undefined, "the empty pattern is absent");
	assert.equal(isEventLine(policy, "anything"), true);
	assert.deepEqual(policy, plain(DEFAULT_TIMEOUT_MS), "the same resolved policy as with no parameter at all");
	assert.equal(resolveWatchPolicy({ notifyOn: " " }).notifyOn?.source, " ", "a whitespace pattern is a pattern (it matches lines with a space)");
});

test("#16: notifyOn in its three spellings — tick, /tick/ and /tick/i — are one pattern: the delimiters are stripped, the flags i m s are honoured, nothing else is added", () => {
	// [as written, the source it compiles to (undefined = no filter at all), its flags]
	const cases: [string, string | undefined, string][] = [
		["tick", "tick", ""],
		["/tick/", "tick", ""], // the delimiters are stripped
		["/tick/i", "tick", "i"], // the same source, with its flag
		["/^ERR/ms", "^ERR", "ms"],
		["/^keep\\//", "^keep\\/", ""], // an escaped slash inside the literal is the source's own escape, kept as written
		["/a\\/b/", "a\\/b", ""],
		["\\/api\\/", "\\/api\\/", ""], // a pattern that must start with a slash escapes it: a bare pattern matching /api/
		["/api/", "api", ""], // a slash-delimited path is read in the literal spelling: the pattern api
		["/", "\\/", ""], // a lone slash has no closing delimiter: a bare pattern matching a slash
		["//", undefined, ""], // an empty literal source is no filter at all, like the empty string — not /(?:)/
		["//i", undefined, ""],
	];
	for (const [pattern, source, flags] of cases) {
		const re = resolveWatchPolicy({ notifyOn: pattern }).notifyOn;
		if (source === undefined) {
			assert.equal(re, undefined, `notifyOn ${JSON.stringify(pattern)}: no filter`);
			assert.equal(isEventLine(resolveWatchPolicy({ notifyOn: pattern }), "anything"), true);
			continue;
		}
		assert.equal(re?.source, source, `notifyOn ${JSON.stringify(pattern)}: the source`);
		assert.equal(re?.flags, flags, `notifyOn ${JSON.stringify(pattern)}: the flags`);
	}
	const flagged = resolveWatchPolicy({ notifyOn: "/tick/i" }).notifyOn!;
	assert.equal(isEventLine({ notifyOn: flagged, untilExit: false, stallMs: 0 }, "TICK 1"), true, "/tick/i matches TICK");
	assert.equal(isEventLine(resolveWatchPolicy({ notifyOn: "tick" }), "TICK 1"), false, "tick alone stays case-sensitive");
	assert.equal(String(flagged), "/tick/i", "the effective regex, as the result text shows it");
	// A bare pattern that merely starts with a slash is still a pattern: only a closing delimiter makes the literal form.
	assert.equal(resolveWatchPolicy({ notifyOn: "/tick" }).notifyOn?.source, "\\/tick");
	assert.equal(resolveWatchPolicy({ notifyOn: "^/api/" }).notifyOn?.source, "^\\/api\\/");
});

test("#16: a flag outside i, m, s is refused like an invalid pattern (g and y would make the regex stateful under test(); the issue names i, m, s)", () => {
	for (const bad of ["/tick/g", "/tick/y", "/tick/u", "/tick/e", "/tick/I"]) {
		assert.throws(
			() => resolveWatchPolicy({ notifyOn: bad }),
			(err: unknown) => err instanceof Error && /^notifyOn must be a valid JavaScript regular expression/.test(err.message) && /flags i, m, s/.test(err.message),
			`notifyOn ${JSON.stringify(bad)}`,
		);
	}
	for (const bad of ["[", "/(/", "/(/i", "/tick/ii", "/a[/]b/"]) {
		// `/a[/]b/`: the literal closes at the first unescaped /, the one inside the character class, so what follows reads as flags `]b/` and is refused (the spelling is `/a[\/]b/`).
		assert.throws(() => resolveWatchPolicy({ notifyOn: bad }), /^Error: notifyOn must be a valid JavaScript regular expression/, `notifyOn ${JSON.stringify(bad)}`);
	}
});
