import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

import { createBashWatch, type BashWatch, type BashWatchOptions } from "../src/bash-watch.ts";
import { groupAlive } from "../src/job.ts";
import type { JobExit } from "../src/jobs.ts";
import { renderNotice } from "../src/notice.ts";
import { logPaths } from "../src/paths.ts";
import { resolveQuietPolicy } from "../src/policy.ts";
import { formatMonitorList, formatMonitorsLine, WatchRegistry, type WatchLike } from "../src/registry.ts";
import type { Notice } from "../src/watch-core.ts";

/**
 * Real processes through the Node-only watch stack (spawn → log files → tail →
 * batch → notice), the same one `index.ts` drives with `pi.sendMessage` as the
 * only addition. Every process group created is recorded and killed (SIGKILL,
 * by pgid only — never by name) on teardown.
 */
const pgids: number[] = [];
const dirs: string[] = [];
after(() => {
	for (const pgid of pgids) {
		if (pgid <= 0) continue; // a job that never spawned has no group — and kill(0, …) would be our own
		try {
			process.kill(-pgid, "SIGKILL");
		} catch {
			// already gone
		}
	}
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor<T>(probe: () => T | undefined, what: string, timeoutMs = 10_000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = probe();
		if (value !== undefined) return value;
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await sleep(20);
	}
}

interface Recorded extends Notice {
	text: string;
}

interface Harness {
	watch: BashWatch;
	notices: Recorded[];
	/** The job's exit as reported to the runtime (`onExit`): observed with or without a watch. */
	exits: JobExit[];
	final(): Recorded | undefined;
	registry: WatchRegistry<WatchLike>;
	dir: string;
}

function start(command: string, overrides: Partial<BashWatchOptions> = {}): Harness {
	const dir = mkdtempSync(join(tmpdir(), "pi-monitor-watch-"));
	dirs.push(dir);
	const notices: Recorded[] = [];
	const exits: JobExit[] = [];
	const registry = new WatchRegistry<WatchLike>();
	const watch = createBashWatch({
		id: "mon-1",
		description: "desc",
		command,
		timeoutMs: 0,
		logDirectory: dir,
		pollMs: 25,
		flushMs: 80,
		deliver: (notice) => notices.push({ ...notice, text: renderNotice(notice.watch, notice.lines, notice.isFinal, notice.reason) }),
		onEnded: (core) => registry.remove(core.id),
		onExit: (exit) => exits.push(exit),
		...overrides,
	});
	registry.add(watch);
	if (watch.pgid) pgids.push(watch.pgid);
	return {
		watch,
		notices,
		exits,
		registry,
		dir,
		final: () => notices.find((n) => n.isFinal),
	};
}

const gone = (h: Harness, ms = 3_000) => waitFor(() => (groupAlive(h.watch.pgid) ? undefined : true), "the group to be gone", ms);

const allLines = (notices: Recorded[]) => notices.flatMap((n) => n.lines);
const seq = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `line ${from + i}`);

test("AC (b): 1000 lines printed quickly → every notice names the log path and the file holds all 1000 lines", { timeout: 20_000 }, async () => {
	const h = start("seq 1 1000");
	const final = await waitFor(() => h.final(), "the exit notice");
	assert.match(final.reason!, /^exited/);
	assert.ok(h.notices.length >= 1);
	const logs = logPaths(h.dir, "mon-1");
	assert.deepEqual(h.watch.logs, logs);
	for (const n of h.notices) {
		assert.ok(n.text.includes(`Full output: ${logs.stdout} (stderr: ${logs.stderr})`), `notice names the log paths:\n${n.text}`);
	}
	assert.ok(final.text.includes("Total events: 1000"), final.text);
	const file = readFileSync(logs.stdout, "utf8").split("\n");
	assert.equal(file.at(-1), "", "the file ends with a newline");
	assert.deepEqual(file.slice(0, 1000).map(Number), Array.from({ length: 1000 }, (_, i) => i + 1), "all 1000 lines, in order");
	assert.equal(readFileSync(logs.stderr, "utf8"), "");
	assert.equal(h.registry.size, 0, "an exited watch is forgotten");
});

test("earlier content in the log files (same id, previous session) is not replayed; only the job's own output is", { timeout: 20_000 }, async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-monitor-watch-"));
	dirs.push(dir);
	const logs = logPaths(dir, "mon-1");
	writeFileSync(logs.stdout, "old-1\nold-2\n");
	writeFileSync(logs.stderr, "old-err\n");
	const h = start("echo new", { logDirectory: dir });
	const final = await waitFor(() => h.final(), "the exit notice");
	assert.deepEqual(allLines(h.notices), ["new"]);
	assert.equal(readFileSync(logs.stdout, "utf8"), "old-1\nold-2\nnew\n", "appended, nothing deleted");
	assert.equal(readFileSync(logs.stderr, "utf8"), "old-err\n");
	assert.ok(final.text.includes(`Full output: ${logs.stdout}`));
});

test("AC (c): stderr lines arrive tagged [stderr]; the stderr log itself is untagged", { timeout: 20_000 }, async () => {
	const h = start("echo out; echo err >&2; echo err2 >&2");
	const final = await waitFor(() => h.final(), "the exit notice");
	const lines = allLines(h.notices);
	assert.deepEqual(lines, ["out", "[stderr] err", "[stderr] err2"]);
	assert.ok(final.text.includes("[stderr] err\n[stderr] err2"), final.text);
	assert.equal(readFileSync(logPaths(h.dir, "mon-1").stderr, "utf8"), "err\nerr2\n");
});

test("AC (d): log file deleted while the command runs → tailing resumes from the start of the new file, no crash", { timeout: 20_000 }, async () => {
	const h = start("echo line-1; sleep 0.6; echo line-2");
	const logs = logPaths(h.dir, "mon-1");
	await waitFor(() => h.notices.find((n) => n.lines.includes("line-1")), "the first notice");

	unlinkSync(logs.stdout);
	// The job keeps writing to the unlinked inode (its fd cannot follow the path);
	// whatever appears at the path again is a new file and must be read from its start.
	await sleep(150);
	appendFileSync(logs.stdout, "new-1\nnew-2\n");

	const final = await waitFor(() => h.final(), "the exit notice");
	assert.match(final.reason!, /^exited/);
	const lines = allLines(h.notices);
	assert.ok(lines.includes("line-1"));
	assert.ok(lines.includes("new-1") && lines.includes("new-2"), `the new file was tailed from offset 0: ${JSON.stringify(lines)}`);
	assert.ok(!lines.includes("line-2"), "output written to the unlinked inode is gone with it (documented)");
	assert.equal(readFileSync(logs.stdout, "utf8"), "new-1\nnew-2\n");
	assert.ok(final.text.includes(`Full output: ${logs.stdout}`));
});

test("stop (what monitor_stop does): the watch ends silently, is forgotten, and the job's group is gone", { timeout: 20_000 }, async () => {
	const h = start("sleep 600");
	await sleep(150);
	assert.equal(h.registry.get("mon-1"), h.watch, "listed while running");
	assert.match(formatMonitorsLine(h.watch.core), /^mon-1 \[bash\] desc — 0 events, \d+s$/);

	h.watch.end("stopped"); // no notice
	h.watch.job.kill();

	assert.equal(h.registry.get("mon-1"), undefined);
	assert.equal(formatMonitorList([], h.registry.list().map((w) => w.core)), "No running monitors.");
	await gone(h, 2_000);
	assert.throws(() => process.kill(-h.watch.pgid, 0), { code: "ESRCH" });
	await sleep(100);
	assert.equal(h.notices.length, 0, "a stop sends no notice, not even a final one");
	assert.deepEqual(h.exits, [{ code: null, signal: "SIGTERM" }], "the job's exit is still observed once the watch is gone");
});

test("stop: a background child (`sleep 600 &`) dies with the group, not only the shell", { timeout: 20_000 }, async () => {
	const h = start("sleep 600 & sleep 600");
	await sleep(200);
	h.watch.job.kill();
	await gone(h);
	assert.throws(() => process.kill(-h.watch.pgid, 0), { code: "ESRCH" });
});

test("AC (a): deadline → the watch ends with a deadline notice that says the job is still running and how to re-attach; the process is alive", { timeout: 20_000 }, async () => {
	const h = start("sleep 30", { timeoutMs: 500 });
	await sleep(650);
	const final = h.final();
	assert.ok(final, "the watch ended at the deadline");
	assert.equal(final.reason, "deadline");
	assert.ok(final.text.includes("The job is still running (pid " + h.watch.pid + ")"), final.text);
	assert.ok(final.text.includes('Re-attach with monitor_attach({"taskId": "mon-1"})'), final.text);
	assert.ok(!final.text.includes("Re-arm"), "the job must not be re-run: " + final.text);
	assert.ok(final.text.includes(`Full output: ${logPaths(h.dir, "mon-1").stdout}`));
	assert.equal(h.registry.size, 0, "the watch is forgotten, the job is not");
	assert.equal(groupAlive(h.watch.pgid), true, "the job survived its watch's deadline");
	assert.equal(h.exits.length, 0, "nothing exited");
	assert.deepEqual(h.notices, [final], "one notice: the deadline (no exit, no stop)");
	h.watch.job.kill();
	await gone(h, 2_000);
});

test("deadline: lines still on disk when it passes are carried by the deadline notice (nothing is lost to the re-attached watch)", { timeout: 20_000 }, async () => {
	const h = start("echo before; sleep 30", { timeoutMs: 400, flushMs: 10_000 });
	const final = await waitFor(() => h.final(), "the deadline notice");
	assert.equal(final.reason, "deadline");
	assert.deepEqual(final.lines, ["before"], "polled from the log at the deadline although the batch timer had not fired");
	assert.equal(groupAlive(h.watch.pgid), true);
	h.watch.job.kill();
	await gone(h, 2_000);
});

test("events are batched: lines within the flush interval share one notice; caps stay (15 shown, drop-oldest counted); the exit notice carries the last 15 event lines (repeats included)", { timeout: 20_000 }, async () => {
	const h = start("for i in $(seq 1 40); do echo line-$i; done; sleep 0.3; echo tail");
	await waitFor(() => h.final(), "the exit notice");
	const events = h.notices.filter((n) => !n.isFinal);
	assert.ok(events.length >= 1 && events.length <= 2, `one batch, maybe a second for the tail: ${events.length}`);
	const first = events[0];
	assert.equal(first.lines.length, 40);
	assert.equal(first.text.split("\n").filter((l) => l.startsWith("line-")).length, 15);
	assert.ok(first.text.includes("… (+25 more, total 40 events)"), first.text);
	const final = h.notices.find((n) => n.isFinal)!;
	assert.deepEqual(final.lines, [...Array.from({ length: 14 }, (_, i) => `line-${i + 27}`), "tail"], "the tail: line-27 … line-40 again (most of them already delivered as events), then the line after the batch");
});

test("AC (a): untilExit, 24 lines, exit → the exit notice is the only notice; its body is lines 10–24 (the last 15) in order, Total events: 24, nothing dropped, the Last events: label and the log-path line", { timeout: 20_000 }, async () => {
	const h = start("for i in $(seq 1 24); do echo line $i; done", { quiet: resolveQuietPolicy({ untilExit: true }) });
	const final = await waitFor(() => h.final(), "the exit notice");
	await sleep(150); // past the debounce: a second notice would have come by now
	assert.equal(final.reason, "exited cleanly");
	assert.deepEqual(h.notices, [final], "the exit notice is the only notice");
	assert.deepEqual(final.lines, seq(10, 24));
	const logs = h.watch.logs;
	assert.equal(final.text, `[Monitor mon-1 — desc] Watch ended (exited cleanly) after 0s. Total events: 24. Last events:\n${seq(10, 24).join("\n")}\nFull output: ${logs.stdout} (stderr: ${logs.stderr})`);
});

test("#25: untilExit, 300 lines, exit → the exit notice carries lines 286–300 with Total events: 300 and no `dropped`: a quiet watch buffers nothing, so nothing overflows", { timeout: 20_000 }, async () => {
	const h = start("for i in $(seq 1 300); do echo line $i; done", { quiet: resolveQuietPolicy({ untilExit: true }) });
	const final = await waitFor(() => h.final(), "the exit notice");
	await sleep(150); // past the debounce: a second notice would have come by now
	assert.equal(final.reason, "exited cleanly");
	assert.deepEqual(h.notices, [final], "the exit notice is the only notice");
	assert.deepEqual(final.lines, seq(286, 300), "the tail: line 286 … line 300");
	const logs = h.watch.logs;
	assert.equal(final.text, `[Monitor mon-1 — desc] Watch ended (exited cleanly) after 0s. Total events: 300. Last events:\n${seq(286, 300).join("\n")}\nFull output: ${logs.stdout} (stderr: ${logs.stderr})`);
	assert.ok(!final.text.includes("dropped"), `nothing dropped — not a count of lines the reader never saw: ${final.text}`);
	assert.equal(readFileSync(logs.stdout, "utf8").split("\n").filter(Boolean).length, 300, "the log keeps every line");
});

test("AC (b): without untilExit, 24 lines and the exit within flushMs → no events notice; the exit notice carries lines 10–24 (the tracer bullet: a real job, the tail in the exit notice)", { timeout: 20_000 }, async () => {
	const h = start("for i in $(seq 1 24); do echo line $i; done", { flushMs: 5_000 }); // the exit is within the debounce by a wide margin
	const final = await waitFor(() => h.final(), "the exit notice");
	await sleep(150);
	assert.deepEqual(h.notices, [final], "no events notice: the job exited before the debounce");
	assert.deepEqual(final.lines, seq(10, 24));
	assert.ok(final.text.includes(`Total events: 24. Last events:\nline 10\n`), final.text);
	assert.ok(final.text.includes(`Full output: ${h.watch.logs.stdout} (stderr: ${h.watch.logs.stderr})`), final.text);
});

test("AC (c): without untilExit, one line, a wait longer than flushMs, a 4-line block, exit → the first line goes in an events notice (today's text, byte for byte); the exit notice carries that line again followed by the block", { timeout: 20_000 }, async () => {
	const h = start("echo first; sleep 0.3; for i in 1 2 3 4; do echo block-$i; done");
	const events = await waitFor(() => (h.notices.filter((n) => !n.isFinal).length === 1 ? h.notices.filter((n) => !n.isFinal) : undefined), "the events notice");
	const logs = h.watch.logs;
	assert.deepEqual(events[0].lines, ["first"]);
	assert.equal(events[0].text, `[Monitor mon-1 — desc] 1 new event(s) (total 1):\nfirst\nFull output: ${logs.stdout} (stderr: ${logs.stderr})\nKeep working on your current task; react to this only if the events require it.`);
	const final = await waitFor(() => h.final(), "the exit notice");
	assert.equal(h.notices.length, 2, "one events notice, one exit notice");
	assert.deepEqual(final.lines, ["first", "block-1", "block-2", "block-3", "block-4"], "the repeat is the contract");
	assert.ok(final.text.includes("Total events: 5. Last events:\nfirst\nblock-1\nblock-2\nblock-3\nblock-4\n"), final.text);
});

test("AC (d): the default policy, 20 lines, a deadline → the lines go out as one events notice first (first 15 + summary), then the deadline notice carries lines 6–20: delivered or not; the job keeps running", { timeout: 20_000 }, async () => {
	const h = start("for i in $(seq 1 20); do echo line $i; done; sleep 30", { timeoutMs: 500 });
	const final = await waitFor(() => h.final(), "the deadline notice");
	assert.equal(final.reason, "deadline");
	const events = h.notices.filter((n) => !n.isFinal);
	assert.equal(events.length, 1, `the 20 lines went out as one events notice before the deadline: ${JSON.stringify(events.map((n) => n.lines.length))}`);
	assert.ok(events[0].text.includes("… (+5 more, total 20 events)"), events[0].text);
	assert.deepEqual(final.lines, seq(6, 20));
	assert.match(final.text, /\] Watch ended \(deadline\) after \d+s\. Total events: 20\. Last events:\nline 6\n/, final.text);
	assert.ok(final.text.includes("The job is still running (pid " + h.watch.pid + ")"), final.text);
	assert.equal(groupAlive(h.watch.pgid), true, "the job survived its watch's deadline");
	h.watch.job.kill();
	await gone(h, 2_000);
});

test("AC (g): with notifyOn the tail holds only the matching lines, like the events notices; the log keeps the rest", { timeout: 20_000 }, async () => {
	const h = start('for i in $(seq 1 20); do echo "drop $i"; echo "keep $i"; done', { quiet: resolveQuietPolicy({ notifyOn: "^keep", untilExit: true }) });
	const final = await waitFor(() => h.final(), "the exit notice");
	assert.deepEqual(h.notices, [final]);
	assert.deepEqual(final.lines, Array.from({ length: 15 }, (_, i) => `keep ${i + 6}`), "keep 6 … keep 20: the drops never entered the tail");
	assert.ok(final.text.includes("Total events: 20. Last events:\nkeep 6\n"), final.text);
	assert.equal(readFileSync(logPaths(h.dir, "mon-1").stdout, "utf8").split("\n").filter((l) => l.startsWith("drop ")).length, 20, "the log is unfiltered");
});

test("session shutdown: end(detached) ends the watch with no notice and forgets it — the job's group keeps running (ticket #8: shutdown kills nothing; the runtime then releases the job)", { timeout: 20_000 }, async () => {
	const h = start("sleep 600");
	await sleep(150);
	h.watch.end("detached"); // what session_shutdown does for a bash watch (the runtime's shutdown(), then job.release())
	h.registry.clear();
	assert.equal(h.notices.length, 0);
	assert.equal(h.watch.core.endReason, "detached");
	await sleep(300);
	assert.equal(groupAlive(h.watch.pgid), true, "the job outlives the watch");
	process.kill(-h.watch.pgid, "SIGKILL"); // this test ends it (by pgid)
});

test("spawn failure (log directory cannot be created) → [spawn error] event and an error notice, nothing left running", { timeout: 20_000 }, async () => {
	const file = join(mkdtempSync(join(tmpdir(), "pi-monitor-watch-")), "not-a-dir");
	dirs.push(join(file, ".."));
	writeFileSync(file, "");
	const h = start("sleep 600", { logDirectory: join(file, "pi-monitor") });
	const final = await waitFor(() => h.final(), "the error notice");
	assert.equal(final.reason, "error");
	assert.deepEqual(final.lines.map((l) => l.replace(/: .*$/, "")), ["[spawn error] ENOTDIR"]);
	assert.equal(h.watch.pgid, 0);
	assert.equal(h.registry.size, 0);
	assert.deepEqual(h.exits, [], "nothing was started, so nothing exited");
});

test("spawn failure reported after the call (shell not found) → [spawn error] with the real errno, an error notice, nothing left running, no uncaught exception", { timeout: 20_000 }, async () => {
	let uncaught: unknown;
	const trap = (err: unknown) => {
		uncaught = err;
	};
	process.once("uncaughtException", trap);
	try {
		const h = start("x", { shell: "/nonexistent/sh" });
		const final = await waitFor(() => h.final(), "the error notice");
		assert.equal(final.reason, "error");
		assert.deepEqual(final.lines, ["[spawn error] spawn /nonexistent/sh ENOENT"]);
		assert.ok(final.text.includes(`Full output: ${logPaths(h.dir, "mon-1").stdout}`), final.text);
		assert.equal(h.watch.pgid, 0);
		assert.equal(h.registry.size, 0, "the watch is forgotten");
		await sleep(50); // a late uncaught exception would surface here
		assert.equal(uncaught, undefined, "no uncaughtException fired");
	} finally {
		process.off("uncaughtException", trap);
	}
});
