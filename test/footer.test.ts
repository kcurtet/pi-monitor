import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { formatElapsed, formatFooter, paintFooter, shortDescription, type FooterJob, type FooterLine } from "../src/footer.ts";

/**
 * The footer line (R1): pure text + per-segment tones. The test names start
 * with the acceptance-criteria letter of ticket #6.
 */
const T0 = 1_700_000_000_000;
const S = 1_000;

function job(id: string, overrides: Partial<FooterJob> = {}): FooterJob {
	return { id, description: `job ${id}`, startedAt: T0, endedAt: undefined, state: "running", exit: undefined, blocked: false, stalled: false, ...overrides };
}

/** The ids in the order the line lists them (the `+N more` segment has none). */
const ids = (line: FooterLine) => line.segments.slice(1).flatMap((s) => {
	const m = /^ · (?:⛔ |⚠ )?(mon-\d+) /.exec(s.text);
	return m ? [m[1]] : [];
});

test("AC (a): no jobs → nothing to show (no line at all, so no `monitor 0 running` header)", () => {
	assert.equal(formatFooter([], T0), undefined);
});

test("AC (b): a running job mon-1 \"build\" → running count, id, description and an elapsed that reaches 3 s after 3 s", () => {
	const line = formatFooter([job("mon-1", { description: "build" })], T0 + 3 * S)!;
	assert.equal(line.text, "monitor 1 running · mon-1 build 3s");
	assert.match(line.text, /mon-1 build (\d+)s/);
	assert.ok(Number(/build (\d+)s/.exec(line.text)![1]) >= 3, "at least 3 s");
	assert.equal(line.tone, "dim");
});

test("elapsed format: seconds under a minute, m s up to an hour, h m beyond; never negative", () => {
	assert.equal(formatElapsed(0), "0s");
	assert.equal(formatElapsed(12 * S), "12s");
	assert.equal(formatElapsed(65 * S), "1m 05s");
	assert.equal(formatElapsed(59 * S + 600), "1m 00s");
	assert.equal(formatElapsed((2 * 3600 + 13 * 60) * S), "2h 13m");
	assert.equal(formatElapsed(-5 * S), "0s");
});

test("AC (c): a blocked job and two running jobs → the blocked one is first, with ⛔, the others by start time", () => {
	const line = formatFooter(
		[job("mon-1"), job("mon-2", { startedAt: T0 + S }), job("mon-3", { startedAt: T0 + 2 * S, blocked: true })],
		T0 + 4 * S,
	)!;
	assert.equal(line.text, "monitor 3 running · ⛔ mon-3 job mon-3 2s · mon-1 job mon-1 4s · mon-2 job mon-2 3s");
	assert.equal(ids(line)[0], "mon-3");
	assert.equal(line.tone, "error");
});

test("stalled: ⚠ after the blocked ones, before the rest, with the warning tone; a job that is both shows ⛔ only", () => {
	const line = formatFooter(
		[job("mon-1", { stalled: true }), job("mon-2", { blocked: true, stalled: true }), job("mon-3"), job("mon-4", { stalled: true, startedAt: T0 - S })],
		T0,
		4, // all four listed: the order is what is under test
	)!;
	assert.equal(line.text, "monitor 4 running · ⛔ mon-2 job mon-2 0s · ⚠ mon-4 job mon-4 1s · ⚠ mon-1 job mon-1 0s · mon-3 job mon-3 0s");
	assert.deepEqual(line.segments.map((s) => s.tone), ["dim", "error", "warning", "warning", "dim"]);
	assert.equal(line.tone, "error", "the strongest flag colours the line");
	const stalledOnly = formatFooter([job("mon-1", { stalled: true })], T0)!;
	assert.equal(stalledOnly.text, "monitor 1 running · ⚠ mon-1 job mon-1 0s");
	assert.equal(stalledOnly.tone, "warning");
});

test("AC (d): five running jobs → three are listed, then `+2 more`", () => {
	const line = formatFooter([1, 2, 3, 4, 5].map((n) => job(`mon-${n}`)), T0)!;
	assert.equal(line.text, "monitor 5 running · mon-1 job mon-1 0s · mon-2 job mon-2 0s · mon-3 job mon-3 0s · +2 more");
	assert.deepEqual(ids(line), ["mon-1", "mon-2", "mon-3"]);
	const four = formatFooter([1, 2, 3, 4].map((n) => job(`mon-${n}`)), T0)!;
	assert.ok(four.text.endsWith("· +1 more"));
	const three = formatFooter([1, 2, 3].map((n) => job(`mon-${n}`)), T0)!;
	assert.ok(!three.text.includes("more"), three.text);
});

test("AC (e): a job that exited with code 0 during the runtime → `exit 0` for it, listed while nothing else runs", () => {
	const line = formatFooter([job("mon-1", { state: "exited", exit: { code: 0, signal: null }, endedAt: T0 + 2 * S })], T0 + 60 * S)!;
	assert.equal(line.text, "monitor 0 running · mon-1 job mon-1 exit 0");
	const failed = formatFooter([job("mon-1", { state: "exited", exit: { code: 3, signal: null }, endedAt: T0 + S })], T0)!;
	assert.match(failed.text, /mon-1 job mon-1 exit 3$/);
	const killed = formatFooter([job("mon-1", { state: "killed", exit: { code: null, signal: "SIGTERM" }, endedAt: T0 + S })], T0)!;
	assert.match(killed.text, /mon-1 job mon-1 killed$/);
	const signalled = formatFooter([job("mon-1", { state: "exited", exit: { code: null, signal: "SIGKILL" }, endedAt: T0 + S })], T0)!;
	assert.match(signalled.text, /mon-1 job mon-1 signal SIGKILL$/);
});

test("AC (f): only jobs that ended in an earlier runtime → nothing to show; running and ended-now jobs in one line", () => {
	// pi evaluates the module once per process — only `/reload` re-evaluates it (`resource-loader.js` `reload()` clears the factory
	// cache; `loader.js:508-536` keeps one factory per module and `:561` calls it per session) — so `/new`, `/resume` and `/fork`
	// each get a fresh runtime from the same module (#13), with its own `bootAt`. The registry is not born empty since #8
	// (`session_start` reconciles every session's records), but `footerJobs()` filters out what ended before this runtime's
	// `bootAt`, so at this pure level "ended in an earlier runtime" is an empty list: no header, no line.
	assert.equal(formatFooter([], T0 + S), undefined);
	const mixed = formatFooter(
		[job("mon-1", { state: "exited", exit: { code: 1, signal: null }, endedAt: T0 + S }), job("mon-2", { startedAt: T0 + 2 * S })],
		T0 + 5 * S,
	)!;
	assert.equal(mixed.text, "monitor 1 running · mon-1 job mon-1 exit 1 · mon-2 job mon-2 3s");
});

test("description: cut to 20 characters with …; tabs and newlines become one space (the footer collapses whitespace anyway)", () => {
	assert.equal(shortDescription("build"), "build");
	assert.equal(shortDescription("a very long description here"), "a very long descrip…");
	assert.equal(shortDescription("a very long description here").length, 20);
	assert.equal(shortDescription("a\tb\n c"), "a b c");
	assert.equal(formatFooter([job("mon-1", { description: "run the whole integration suite" })], T0)!.text, "monitor 1 running · mon-1 run the whole integ… 0s");
});

test("description: the cut is on characters (code points), never inside a surrogate pair — 11 emoji are 11 characters, a longer emoji run is cut whole", () => {
	const emoji = "😀".repeat(11);
	assert.equal(shortDescription(emoji), emoji, "11 characters fit in 20: nothing to cut");
	assert.ok(shortDescription(emoji).isWellFormed());
	const long = "😀".repeat(30);
	const cut = shortDescription(long);
	assert.equal(cut, `${"😀".repeat(19)}…`);
	assert.ok(cut.isWellFormed(), "no lone high surrogate before the ellipsis");
	assert.equal(Array.from(cut).length, 20);
	const bmp = "⛔".repeat(21);
	assert.equal(shortDescription(bmp), `${"⛔".repeat(19)}…`);
	assert.ok(shortDescription(bmp).isWellFormed());
	// An emoji right at the old code-unit edge (19 units): it is the 19th character and is kept whole, or dropped whole.
	assert.equal(shortDescription(`${"a".repeat(18)}😀bbbbb`), `${"a".repeat(18)}😀…`);
	assert.equal(shortDescription(`${"a".repeat(19)}😀bbbb`), `${"a".repeat(19)}…`);
	assert.ok(shortDescription(`${"a".repeat(18)}😀bbbbb`).isWellFormed());
	assert.equal(formatFooter([job("mon-1", { description: long })], T0)!.text, `monitor 1 running · mon-1 ${"😀".repeat(19)}… 0s`);
});

test("paintFooter: each segment gets its own tone through the injected colour function; the plain text is the segments joined", () => {
	const line = formatFooter([job("mon-1", { blocked: true }), job("mon-2")], T0)!;
	assert.equal(line.segments.map((s) => s.text).join(""), line.text);
	assert.equal(paintFooter(line, (tone, text) => `<${tone}>${text}</>`), "<dim>monitor 2 running</><error> · ⛔ mon-1 job mon-1 0s</><dim> · mon-2 job mon-2 0s</>");
});

test("AC (h) glue + README: one status key, painted per segment with the theme, started at session_start (UI modes only), stopped at session_shutdown; /monitors is one multi-line message; README documents both", () => {
	const glue = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
	assert.match(glue, /const STATUS_KEY = "pi-monitor";/);
	assert.match(glue, /setStatus\(STATUS_KEY, paintFooter\(line, \(tone, text\) => ctx\.ui\.theme\.fg\(tone, text\)\)\)/);
	assert.match(glue, /setStatus\(STATUS_KEY, undefined\)/);
	assert.match(glue, /onJobsChanged: \(\) => footer\?\.refresh\(\)/);
	assert.match(glue, /pi\.on\("session_start", async \(_event, ctx\) => \{\s*footer\?\.stop\(\);\s*footer = undefined;/, "started at session start");
	assert.match(glue, /if \(!ctx\.hasUI\) return;[^\n]*\n[\s\S]*?footer = new FooterController\(/, "the controller is created only where there is a footer (the registry reconcile of #8 runs before that guard, in every mode)");
	assert.match(glue, /pi\.on\("session_shutdown", async \(\) => \{\s*footer\?\.stop\(\);\s*footer = undefined;\s*runtime\.shutdown\(\);/);
	assert.match(glue, /ctx\.ui\.notify\(id \? runtime\.detail\(id\)\.text : text, "info"\)/);
	assert.ok(!/for \(const line of lines\) ctx\.ui\.notify/.test(glue), "one message: consecutive notifies collapse into the last line (pi's showStatus)");

	const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
	assert.match(readme, /\/monitors <id>/);
	assert.match(readme, /[Ff]ooter/);
	assert.match(readme, /\+N more/);
});
