import assert from "node:assert/strict";
import test from "node:test";

import {
	exitReason,
	formatBlockedNotice,
	formatEventBody,
	formatEventsNotice,
	formatFinalNotice,
	formatJobEnded,
	formatStalledNotice,
	lastLines,
	renderNotice,
	STALLED_HINT,
	truncateLine,
	type NoticeView,
} from "../src/notice.ts";
import { MAX_EVENTS_PER_NOTICE, MAX_LINE_LENGTH, resolveWatchPolicy } from "../src/policy.ts";
import { logPaths } from "../src/paths.ts";
import { formatAttachResult, formatStarted, formatStopped } from "../src/results.ts";

const STARTED_AT = 1_700_000_000_000;
const seq = (from: number, count: number) => Array.from({ length: count }, (_, i) => `l${from + i}`);

const bash: NoticeView = { id: "mon-1", description: "build", kind: "bash", pid: 4242, startedAt: STARTED_AT, stats: { eventCount: 3, dropped: 0 }, logs: logPaths("/logs", "mon-1") };
const ws: NoticeView = { id: "mon-2", description: "feed", kind: "ws", startedAt: STARTED_AT, stats: { eventCount: 0, dropped: 0 } };

test("truncateLine: lines up to 500 chars are kept as-is; longer ones are cut to 500 and get an ellipsis", () => {
	assert.equal(truncateLine("x".repeat(MAX_LINE_LENGTH)), "x".repeat(MAX_LINE_LENGTH));
	assert.equal(truncateLine("x".repeat(MAX_LINE_LENGTH + 1)), "x".repeat(MAX_LINE_LENGTH) + "…");
});

test("events notice: header, count, the lines themselves and the keep-working footer", () => {
	const text = formatEventsNotice({ ...bash, stats: { eventCount: 2, dropped: 0 } }, ["ERR boom", "[stderr] oops"]);
	assert.equal(
		text,
		[
			"[Monitor mon-1 — build] 2 new event(s) (total 2):",
			"ERR boom",
			"[stderr] oops",
			`Full output: ${bash.logs!.stdout} (stderr: ${bash.logs!.stderr})`,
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
	const text = formatEventsNotice({ ...bash, logs: undefined }, ["y".repeat(600)]);
	assert.ok(text.includes("y".repeat(MAX_LINE_LENGTH) + "…\n"));
	assert.ok(!text.includes("y".repeat(MAX_LINE_LENGTH + 1)));
});

test("final notice (clean exit): reason, runtime, totals and last events", () => {
	const text = formatFinalNotice(bash, ["done"], "exited cleanly", STARTED_AT + 4_400);
	assert.equal(
		text,
		`[Monitor mon-1 — build] Watch ended (exited cleanly) after 4s. Total events: 3. Last events:\ndone\nFull output: ${bash.logs!.stdout} (stderr: ${bash.logs!.stderr})`,
	);
	assert.ok(!text.includes("Deadline expired"), "only the deadline reason adds a hint");
});

test("final notice: dropped count is reported, and no lines renders as (no events)", () => {
	const text = formatFinalNotice({ ...ws, stats: { eventCount: 3, dropped: 2 } }, [], "exited cleanly", STARTED_AT);
	assert.equal(text, "[Monitor mon-2 — feed] Watch ended (exited cleanly) after 0s. Total events: 3 (2 dropped). Last events:\n(no events)");
});

test("AC (a) deadline notice (command job): says the job is still running and how to re-attach — never to re-run it", () => {
	const text = formatFinalNotice(bash, [], "deadline", STARTED_AT + 600_000);
	assert.equal(
		text,
		[
			"[Monitor mon-1 — build] Watch ended (deadline) after 600s. Total events: 3. Last events:",
			"(no events)",
			`Full output: ${bash.logs!.stdout} (stderr: ${bash.logs!.stderr})`,
			"The job is still running (pid 4242) and keeps writing to its logs; only this watch ended. Re-attach with monitor_attach({\"taskId\": \"mon-1\"}) to get its new output again, or monitor_stop it once you no longer need it.",
		].join("\n"),
	);
	assert.ok(text.includes("still running") && text.includes('monitor_attach({"taskId": "mon-1"})'));
	assert.ok(!text.includes("Re-arm"), "the v0.1 re-arm (start a new Monitor with the same command) hint is gone for jobs");
});

test("deadline notice (ws watch): no job behind it — the v0.1 re-arm hint stays", () => {
	const text = formatFinalNotice(ws, [], "deadline", STARTED_AT + 600_000);
	assert.equal(
		text,
		[
			"[Monitor mon-2 — feed] Watch ended (deadline) after 600s. Total events: 0. Last events:",
			"(no events)",
			"Deadline expired. Re-arm the watch (start a new Monitor with the same command) if you still need it.",
		].join("\n"),
	);
});

test("renderNotice: the glue's entry point — events vs final, with the watch's kind and pid; a non-final `blocked` notice renders the blocked text", () => {
	const events = renderNotice(bash, ["x"], false, undefined, { now: STARTED_AT + 10 });
	assert.ok(events.startsWith("[Monitor mon-1 — build] 1 new event(s) (total 3):"));
	const final = renderNotice(bash, [], true, "deadline", { now: STARTED_AT + 600_000 });
	assert.ok(final.includes("still running (pid 4242)"));
	const blocked = renderNotice(bash, ["[stderr] ::monitor-blocked:: Q2?"], false, "blocked", { question: "Q2?" });
	assert.ok(blocked.startsWith("[Monitor mon-1 — build] Blocked: Q2?\n"), blocked);
	assert.ok(blocked.endsWith("[stderr] ::monitor-blocked:: Q2?"), "the marker line, tagged, is the last line");
});

test("AC (a) text: the blocked notice — header with the question, the instruction to ask the user, the log paths, the marker line last", () => {
	const text = formatBlockedNotice(bash, "Deploy to prod? [y/n]", "::monitor-blocked:: Deploy to prod? [y/n]");
	assert.equal(
		text,
		[
			"[Monitor mon-1 — build] Blocked: Deploy to prod? [y/n]",
			"ask the user in chat; do not kill or re-run the job before the answer; once the answer arrives, either monitor_stop the job and re-run it with the answer, or have the user run the step. The job is left running meanwhile.",
			`Full output: ${bash.logs!.stdout} (stderr: ${bash.logs!.stderr})`,
			"::monitor-blocked:: Deploy to prod? [y/n]",
		].join("\n"),
	);
	assert.ok(!text.includes("Keep working"), "a blocked job is a thing to act on, not background noise");
	assert.ok(!text.includes("Watch ended"), "not a final notice: the watch goes on");
});

test("blocked notice: a bare marker shows (no question); a long marker line is cut to the per-notice cap; no log files → no log line", () => {
	assert.ok(formatBlockedNotice(bash, "", "::monitor-blocked::").startsWith("[Monitor mon-1 — build] Blocked: (no question)\n"));
	const long = `::monitor-blocked:: ${"q".repeat(600)}`;
	assert.ok(formatBlockedNotice(bash, "q".repeat(600), long).endsWith("q".repeat(MAX_LINE_LENGTH - "::monitor-blocked:: ".length) + "…"), "the 620-char line is cut to 500 chars: the marker plus 480 of its question");
	const wsText = formatBlockedNotice(ws, "Q?", "::monitor-blocked:: Q?");
	assert.equal(wsText.split("\n").length, 3);
	assert.ok(!wsText.includes("Full output"));
});

test("exitReason: code 0 is a clean exit, otherwise the signal or the code is named", () => {
	assert.equal(exitReason(0, null), "exited cleanly");
	assert.equal(exitReason(1, null), "exited (code 1)");
	assert.equal(exitReason(null, "SIGTERM"), "exited (SIGTERM)");
});

test("lastLines: the last 15 complete lines of a log, each truncated to 500 chars; blank pieces dropped", () => {
	assert.deepEqual(lastLines(""), []);
	assert.deepEqual(lastLines("a\nb\n"), ["a", "b"]);
	assert.deepEqual(lastLines("a\nb"), ["a", "b"], "a trailing line without its newline counts");
	assert.deepEqual(lastLines(seq(1, 20).join("\n") + "\n"), seq(6, 15), "only the last 15");
	assert.equal(lastLines("x".repeat(600) + "\n")[0], "x".repeat(MAX_LINE_LENGTH) + "…");
	assert.deepEqual(lastLines("\n\na\n\n"), ["a"], "blank lines are not output");
});

test("AC (c) monitor_attach on an ended job: the result carries the exit and the last lines of both logs, and says no watch was created", () => {
	const logs = logPaths("/logs", "mon-1");
	const text = formatJobEnded(
		{ id: "mon-1", description: "build", state: "exited", exit: { code: 1, signal: null }, startedAt: STARTED_AT, endedAt: STARTED_AT + 3_000, logs },
		{ stdout: ["compiling…", "error: boom"], stderr: ["warn: deprecated"] },
		STARTED_AT + 10_000,
	);
	assert.equal(
		text,
		[
			"Job mon-1 (build) already ended: exit 1 after 3s. No watch was created.",
			`Last lines of ${logs.stdout}:`,
			"compiling…",
			"error: boom",
			`Last lines of ${logs.stderr} (tagged [stderr]):`,
			"[stderr] warn: deprecated",
		].join("\n"),
	);
	const empty = formatJobEnded({ id: "mon-2", description: "t", state: "killed", exit: undefined, startedAt: STARTED_AT, endedAt: STARTED_AT + 5_000, logs: logPaths("/logs", "mon-2") }, { stdout: [], stderr: [] }, STARTED_AT);
	assert.ok(empty.includes("already ended: killed after 5s. No watch was created."));
	assert.ok(empty.includes(`${logPaths("/logs", "mon-2").stdout}:\n(no output)`), empty);
});

test("tool result text: monitor started (id, logs, expiry), attached (policy, nothing replayed), stopped", () => {
	const started = formatStarted({ id: "mon-1", description: "d", kind: "command", policy: { timeoutMs: 60_000, persistent: false, notifyOn: undefined, untilExit: false, stallMs: 0 }, logs: logPaths("/logs", "mon-1") });
	assert.equal(
		started,
		"Monitor started (task mon-1, command, watch ends in 60s unless the job exits first — the job itself keeps running). Logs: /logs/mon-1.stdout.log (stderr: /logs/mon-1.stderr.log). " +
		"You will be notified on each event. Keep working — do not poll or sleep. Events may arrive while you are waiting for the user — an event is not their reply.",
	);
	const emptyPattern = formatStarted({ id: "mon-2", description: "d", kind: "command", policy: resolveWatchPolicy({ notifyOn: "" }), logs: logPaths("/logs", "mon-2") });
	assert.equal(emptyPattern, "Monitor started (task mon-2, command, watch ends in 600s unless the job exits first — the job itself keeps running). Logs: /logs/mon-2.stdout.log (stderr: /logs/mon-2.stderr.log). " +
		"You will be notified on each event. Keep working — do not poll or sleep. Events may arrive while you are waiting for the user — an event is not their reply.", "notifyOn \"\" is no filter: no `Only lines matching /(?:)/` sentence");
	const wsStall = formatStarted({ id: "mon-5", description: "d", kind: "websocket", policy: { timeoutMs: 0, persistent: true, notifyOn: undefined, untilExit: false, stallMs: 5_000 }, logs: undefined });
	assert.doesNotMatch(wsStall, /stalled/, `stallMs is not a ws promise (no job behind it): ${wsStall}`);
	const persistent = formatStarted({ id: "mon-2", description: "d", kind: "websocket", policy: { timeoutMs: 0, persistent: true, notifyOn: undefined, untilExit: false, stallMs: 0 }, logs: undefined });
	assert.ok(persistent.startsWith("Monitor started (task mon-2, websocket, persistent — runs until monitor_stop or session end). "), persistent);

	const attached = formatAttachResult({ id: "mon-1", description: "d", policy: { timeoutMs: 60_000, persistent: false, notifyOn: undefined, untilExit: false, stallMs: 0 }, runningMs: 12_000 });
	assert.equal(
		attached,
		"Attached to job mon-1 (d, running 12s): its new output from now on is delivered as events (nothing is replayed — read the log files for earlier output), then one notice when it exits. " +
		"Watch ends in 60s unless the job exits first — the job itself keeps running. Keep working — do not poll or sleep.",
	);
	const blocked = formatAttachResult({ id: "mon-1", description: "d", policy: { timeoutMs: 60_000, persistent: false, notifyOn: undefined, untilExit: false, stallMs: 0 }, runningMs: 12_000, blocked: "Deploy to prod? [y/n]" });
	assert.equal(
		blocked,
		attached +
			" The job is blocked: Deploy to prod? [y/n]. Ask the user in chat; do not kill or re-run the job before the answer; once it arrives, monitor_stop it and re-run it with the answer, or have the user run the step.",
		"AC (d) text: attaching to a blocked job says so with the question and the short instruction, after the normal attach text",
	);

	assert.doesNotMatch(attached, /The job is stalled/, "attaching never inherits a stalled state: the flag is the new watch's and starts down (spec R6)");
	const startedQuiet = formatStarted({ id: "mon-3", description: "d", kind: "command", policy: { timeoutMs: 60_000, persistent: false, notifyOn: /^ERROR/, untilExit: true, stallMs: 5_000 }, logs: undefined });
	assert.ok(startedQuiet.includes("not on each event (untilExit)") && startedQuiet.includes("Only lines matching /^ERROR/ become events (everything still goes to the log files).") && startedQuiet.includes("If the job prints nothing for 5s you get a stalled notice (the job is never killed for it)."), startedQuiet);
	assert.equal(formatStarted({ id: "mon-4", description: "d", kind: "websocket", policy: { timeoutMs: 60_000, persistent: false, notifyOn: /^ERROR/, untilExit: false, stallMs: 0 }, logs: undefined }).includes("stalled notice"), false, "stallMs 0 says nothing");

	assert.equal(formatStopped({ id: "mon-1", description: "d", kind: "job" }), "Stopped mon-1 (d): its process group was signalled (SIGTERM, SIGKILL after 5 s) and its watch ended without a notice.");
	assert.equal(formatStopped({ id: "mon-2", description: "d", kind: "ws" }), "Stopped mon-2 (d): the WebSocket watch ended without a notice.");
});

test("AC (e) text: the stalled notice — header with the silence, the hint (never killed, ⚠ until it prints again, what to check), the log paths; no log files → no log line", () => {
	const view = { id: "mon-1", description: "build", kind: "bash" as const, pid: 4242, startedAt: 0, stats: { eventCount: 3, dropped: 0 }, logs: logPaths("/logs", "mon-1") };
	assert.equal(
		formatStalledNotice(view, 5_020),
		["[Monitor mon-1 — build] Stalled: no output for 5s.", STALLED_HINT, "Full output: /logs/mon-1.stdout.log (stderr: /logs/mon-1.stderr.log)"].join("\n"),
	);
	assert.match(STALLED_HINT, /still running and was not killed/);
	assert.match(STALLED_HINT, /⚠ until it prints again/);
	assert.match(STALLED_HINT, /stdin is closed/);
	assert.match(STALLED_HINT, /monitor_stop it and run the step non-interactively, or ask the user to run it/);
	assert.equal(formatStalledNotice({ ...view, logs: undefined }, 400).split("\n").length, 2, "no log line without log files");
	assert.match(formatStalledNotice({ ...view, logs: undefined }, 400), /no output for 1s\./, "a sub-second silence rounds up to 1s, never 0s");
	const rendered = renderNotice(view, [], false, "stalled", { silentMs: 5_020 });
	assert.ok(rendered.startsWith("[Monitor mon-1 — build] Stalled: no output for 5s."), "the glue's entry point renders the stalled text");
	assert.doesNotMatch(rendered, /new event|Keep working/, "it is not an events notice");
});
