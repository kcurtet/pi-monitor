import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { MONITOR_ATTACH_DESCRIPTION, MONITOR_DESCRIPTION, MONITOR_GUIDELINES, MONITOR_LIST_NOTE, formatQuietPolicy } from "../src/results.ts";
import { resolveWatchPolicy } from "../src/policy.ts";

/**
 * AC (f): the `monitor` tool description and prompt guidelines teach the
 * blocked protocol. The strings are the ones `index.ts` registers (checked
 * below against its source, since the glue cannot be loaded by node --test).
 */
const RULES: [string, RegExp][] = [
	["the marker", /::monitor-blocked:: <question>/],
	["the keep-running rule", /keeps running \(it never exits on it\)/],
	["the stdin caveat", /stdin is closed/],
	["non-interactive flags", /--yes.*--force.*DEBIAN_FRONTEND=noninteractive/],
	["the no-secrets rule", /[Ss]ecrets never travel through chat/],
];

test("AC (f): the monitor description and its prompt guidelines each mention the marker, the keep-running rule, the stdin caveat and the no-secrets rule", () => {
	for (const [where, text] of [["description", MONITOR_DESCRIPTION], ["guidelines", MONITOR_GUIDELINES.join("\n")]] as const) {
		for (const [rule, pattern] of RULES) assert.match(text, pattern, `${where}: ${rule}`);
	}
	assert.ok(MONITOR_GUIDELINES.length >= 3, "the guidelines are bullets, one rule each at least");
});

test("the blocked-protocol guidelines name the tool they refer to (pi appends them flat, with no tool prefix)", () => {
	const protocol = MONITOR_GUIDELINES.filter((g) => /::monitor-blocked::|stdin is closed|Secrets never/.test(g));
	assert.equal(protocol.length, 3);
	for (const guideline of protocol) assert.match(guideline, /\bmonitor\b/, guideline);
});

test("monitor_attach's description says a blocked job is reported as such", () => {
	assert.match(MONITOR_ATTACH_DESCRIPTION, /blocked/);
	assert.match(MONITOR_ATTACH_DESCRIPTION, /::monitor-blocked::|question/);
});

test("the note monitor_list ends with is one line, this text: a job of another session is checked when listed and when attached, and `exit unknown` is a job that ended unwatched", () => {
	assert.equal(MONITOR_LIST_NOTE, "A job of another pi session (or of an earlier one) is checked when listed and when attached: `running` means its process is alive now; one that ended while nobody watched is recorded `exit unknown` (nobody saw it end).");
	assert.ok(!MONITOR_LIST_NOTE.includes("\n"), "one line");
});

test("monitor_attach's description says a job of another session is checked when it is listed or attached (a stale `running` is not a bug: one whose process is gone is recorded `exit unknown`)", () => {
	assert.match(MONITOR_ATTACH_DESCRIPTION, /checked when it is listed[^.]*or attached/);
	assert.match(MONITOR_ATTACH_DESCRIPTION, /exit unknown/);
});

test("the glue registers exactly these strings (index.ts cannot be imported here: it loads pi)", () => {
	const glue = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
	assert.match(glue, /description:\s*MONITOR_DESCRIPTION,/);
	assert.match(glue, /promptGuidelines:\s*MONITOR_GUIDELINES,/);
	assert.match(glue, /description:\s*MONITOR_ATTACH_DESCRIPTION,/);
});

test("AC (h) tools: the monitor description and a guideline teach the quiet policy (notifyOn, untilExit, stallMs) and the legitimately-silent rule; monitor_attach's description says it takes the same parameters", () => {
	for (const [where, text] of [["description", MONITOR_DESCRIPTION], ["guidelines", MONITOR_GUIDELINES.join("\n")]] as const) {
		for (const parameter of ["notifyOn", "untilExit", "stallMs"]) assert.match(text, new RegExp(`\\b${parameter}\\b`), `${where}: names ${parameter}`);
	}
	assert.match(MONITOR_DESCRIPTION, /legitimately silent|legitimately quiet/, "stallMs is opt-in for a reason");
	assert.match(MONITOR_DESCRIPTION, /debounce|max-wait|30 s/, "the description states the batching");
	const quiet = MONITOR_GUIDELINES.filter((g) => /notifyOn/.test(g));
	assert.equal(quiet.length, 1, "one guideline for the quiet policy");
	assert.match(quiet[0], /\bmonitor\b/, "it names the tool it refers to");
	assert.match(quiet[0], /untilExit/);
	assert.match(quiet[0], /stallMs off|leave stallMs/, "and the legitimately-silent rule");
	assert.match(MONITOR_ATTACH_DESCRIPTION, /notifyOn, untilExit, stallMs|same (policy )?parameters/, "monitor_attach takes the policy parameters too");
});

test("AC (h) README: the quiet parameters and when to use them, the debounce with the max-wait, the until-loop rule, the stalled footer flag", () => {
	const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
	for (const parameter of ["notifyOn", "untilExit", "stallMs"]) assert.match(readme, new RegExp(`\\b${parameter}\\b`), `README names ${parameter}`);
	assert.match(readme, /max-wait|at most 30 s|at most 30s/i, "the debounce's max-wait");
	assert.match(readme, /2 s after the last/i, "the debounce");
	assert.match(readme, /until .*; do sleep 2; done/, "the until-loop pattern");
	assert.match(readme, /legitimately silent/i, "and that it is legitimately silent → stallMs off");
	assert.match(readme, /never killed/i, "a stall never kills the job");
	assert.match(readme, /backtracking/, "notifyOn runs on every raw line in pi's own thread: keep the pattern simple (ReDoS)");
	assert.match(readme, /timers included/, "the layer rule: watch-core.ts and stall-timer.ts are pure under the ledger's definition (no pi, no Node I/O), timers included");
	assert.match(readme, /⚠/, "the stalled flag in the footer");
	assert.match(readme, /stall-timer\.ts/, "the new module in the layout");
	assert.doesNotMatch(readme, /outlives its watch|the job's, like `blocked`/i, "the flag is the watch's (spec R6): no job-level wording left");
});

test("#16: the quiet-policy text shows the effective regex — /tick/ and /tick/i — never the escaped delimiters; NOTIFY_ON_TEXT states the format with an example; the README mentions it", () => {
	for (const pattern of ["/tick/", "/tick/i"]) {
		const text = formatQuietPolicy(resolveWatchPolicy({ notifyOn: pattern }));
		assert.match(text, new RegExp(`Only lines matching ${pattern} become events`), `${pattern}: ${text}`);
		assert.doesNotMatch(text, /\\\//, `${pattern}: the delimiters are never escaped in the text (${text})`);
	}
	assert.match(formatQuietPolicy(resolveWatchPolicy({ notifyOn: "tick" })), /Only lines matching \/tick\/ become events/, "a bare pattern is shown as the regex it is");
	// NOTIFY_ON_TEXT is the parameter's description as the glue registers it (the constant lives with the other tool text).
	const sources = readFileSync(new URL("../index.ts", import.meta.url), "utf8") + readFileSync(new URL("../src/results.ts", import.meta.url), "utf8");
	const description = /NOTIFY_ON_TEXT = "([^"]*)"/.exec(sources)?.[1];
	assert.ok(description, "the glue's sources define NOTIFY_ON_TEXT");
	assert.match(description, /`tick`, `\/tick\/` or `\/tick\/i`|tick, \/tick\/ or \/tick\/i/, `the three spellings, with the example: ${description}`);
	assert.match(description, /i, m, s/, "the flags honoured");
	assert.match(sources, /notifyOn: Type\.Optional\(Type\.String\(\{ description: NOTIFY_ON_TEXT \}\)\)/, "the parameter carries it");
	const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
	assert.match(readme, /`tick`, `\/tick\/` or `\/tick\/i`/, "README: the three spellings");
	assert.match(readme, /`i`, `m`, `s`/, "README: the flags");
	assert.doesNotMatch(readme, /no flags\)/, "README: the old \"case-sensitive, no flags\" is gone");
});

test("AC (k) README: the batching paragraph carries the whole contract sentence (events notices as today; the final notice additionally shows the last 15 event lines, delivered or not) and says under untilExit nothing is buffered, nothing is dropped; the untilExit bullet no longer says `last events`; the module map names the 15-line tail ring", () => {
	const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
	const line = (start: string): string => {
		const found = readme.split("\n").find((l) => l.startsWith(start));
		assert.ok(found, `README has a line starting ${JSON.stringify(start)}`);
		return found!;
	};
	const batching = line("**Batching is a debounce with a max-wait**");
	// The contract sentence whole, not two fragments of it; a leading capital is tolerated.
	assert.match(batching, /[Ee]ach event line goes to the events notices as today \(batched; a notice shows its first 15 lines and summarises the rest; none under untilExit\); the final notice additionally shows the last 15 event lines the watch saw, delivered or not(?!\w)/, "the batching paragraph carries the contract sentence, verbatim");
	assert.match(batching, /nothing is buffered, nothing is dropped/, "the parenthetical: under untilExit nothing is buffered, nothing is dropped");
	assert.doesNotMatch(batching, /on every notice/, "the dropped count is not on every notice: blocked, stalled and small events notices carry none");
	assert.match(batching, /a notice says so only when lines were dropped — the events notice in its summary line, the final one in its header/, "where the dropped count really appears (formatEventBody, formatFinalNotice)");
	assert.doesNotMatch(line("- **`untilExit: true`**"), /last events/, "the \"last events\" sentence moved from the untilExit bullet to the batching paragraph");
	const buffer = line("src/event-buffer.ts");
	assert.match(buffer, /15-line tail ring/, "the module map names the ring's home");
	assert.match(buffer, /`record`/, "and the method that writes it");
	assert.match(line("src/watch-core.ts"), /15-line tail ring/, "the core's line names the ring too");
});
