import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { MONITOR_ATTACH_DESCRIPTION, MONITOR_DESCRIPTION, MONITOR_GUIDELINES } from "../src/results.ts";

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

test("the glue registers exactly these strings (index.ts cannot be imported here: it loads pi)", () => {
	const glue = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
	assert.match(glue, /description:\s*MONITOR_DESCRIPTION,/);
	assert.match(glue, /promptGuidelines:\s*MONITOR_GUIDELINES,/);
	assert.match(glue, /description:\s*MONITOR_ATTACH_DESCRIPTION,/);
});
