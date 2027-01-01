import assert from "node:assert/strict";
import test, { after } from "node:test";

import { harness, jobState, sleep, teardown, waitGone, waitFor, type Harness } from "./helpers.ts";
import { renderWidget } from "../src/widget.ts";

/**
 * What the runtime tells the widget (`widgetJobs()`), on real processes:
 * the state per job (running, quiet, blocked, stalled, ended), the last
 * line, the outcome, the dropped counter, and the `onEvent` hook the widget
 * refreshes on. The render itself is `test/widget.test.ts`. Every process
 * group created is recorded and killed on `teardown()`.
 */
after(teardown);

const widgetJob = (h: Harness, id = "mon-1") => h.rt.widgetJobs().find((job) => job.id === id);

test("a job with a watch reads running, and its last line is the last event's text; onEvent fires per line", { timeout: 20_000 }, async () => {
	let events = 0;
	const h = harness({ onEvent: () => events++ });
	h.start("echo one; echo two; sleep 30", { description: "clock" });
	await waitFor(() => widgetJob(h)?.lastLine === "two", "the last line");
	const job = widgetJob(h)!;
	assert.equal(job.description, "clock");
	assert.equal(job.state, "running");
	assert.equal(job.outcome, undefined);
	assert.ok(job.startedAt > 0);
	assert.ok(events >= 2, "one hook call per line");
	assert.deepEqual(renderWidget(h.rt.widgetJobs(), Date.now(), 80), ["● mon-1 clock · running 0s · two"]);
});

test("a job whose watch ended at the deadline reads quiet while it keeps running", { timeout: 20_000 }, async () => {
	const h = harness();
	h.start("echo hi; sleep 30", { description: "ticker", timeout_ms: 1000 });
	await waitFor(() => h.finals().some((n) => n.reason === "deadline"), "the deadline notice");
	assert.equal(widgetJob(h)!.state, "quiet");
	assert.equal(jobState(h).state, "running");
});

test("a blocked job reads blocked, a stalled one stalled — the job-level flag and the watch's", { timeout: 20_000 }, async () => {
	const h = harness();
	h.start("echo '::monitor-blocked:: Deploy to prod? [y/n]'; sleep 30", { description: "deploy" }); // mon-1
	h.start("sleep 30", { description: "silent worker", stallMs: 1000 }); // mon-2
	await waitFor(() => widgetJob(h, "mon-2")?.state === "stalled", "the stall");
	assert.equal(widgetJob(h, "mon-1")!.state, "blocked");
	assert.equal(widgetJob(h, "mon-1")!.lastLine, "::monitor-blocked:: Deploy to prod? [y/n]");
});

test("a blocked raise refreshes the widget after the flag is up: the onEvent call that follows the marker line renders `blocked`, not the state before it", { timeout: 20_000 }, async () => {
	const states: string[] = [];
	const h = harness({ onEvent: () => states.push(widgetJob(h)?.state ?? "none") });
	h.start("echo ready; sleep 1; echo '::monitor-blocked:: Ship it? [y/n]'; sleep 30", { description: "deploy" });
	await waitFor(() => widgetJob(h)?.state === "blocked", "the blocked state");
	await sleep(100);
	assert.ok(states.includes("blocked"), `an onEvent call renders the raise: ${states.join(",")}`);
	assert.equal(states.at(-1), "blocked");
});

test("ended: a clean exit, a failed exit and a stop each read ended with their outcome", { timeout: 20_000 }, async () => {
	const h = harness();
	h.start("echo bye", { description: "clean" }); // mon-1
	h.start("echo oops >&2; exit 3", { description: "failing" }); // mon-2
	h.start("sleep 30", { description: "stopped one" }); // mon-3
	await waitFor(() => widgetJob(h, "mon-2")?.state === "ended", "mon-2 to end");
	assert.equal(widgetJob(h, "mon-1")!.outcome, "exit 0");
	assert.equal(widgetJob(h, "mon-1")!.lastLine, "bye");
	assert.equal(widgetJob(h, "mon-2")!.outcome, "exit 3");
	assert.equal(widgetJob(h, "mon-2")!.lastLine, "[stderr] oops", "a stderr line is tagged as in the notices");
	assert.equal(widgetJob(h, "mon-3")!.state, "running");
	h.rt.stop({ taskId: "mon-3" });
	await waitFor(() => widgetJob(h, "mon-3")?.state === "ended", "mon-3 to be recorded killed");
	assert.equal(widgetJob(h, "mon-3")!.outcome, "killed(stopped)");
	assert.ok(widgetJob(h, "mon-3")!.endedAt !== undefined);
});

test("the /monitors explorer (NUT-240): every job of the registry as an explorer job — a blocked one carries its question — and its detail lines (cwd, the two tails)", { timeout: 20_000 }, async () => {
	const h = harness();
	h.start("echo out; echo err >&2; sleep 0.3; echo '::monitor-blocked:: Deploy? [y/n]'; sleep 30", { description: "deploy" });
	await waitFor(() => h.rt.explorerJobs()[0]?.question !== undefined, "the blocked question");
	const [job] = h.rt.explorerJobs();
	assert.equal(job.id, "mon-1");
	assert.equal(job.description, "deploy");
	assert.equal(job.state, "blocked");
	assert.equal(job.question, "Deploy? [y/n]");
	const detail = h.rt.detailLines("mon-1")!;
	assert.equal(detail.description, "deploy");
	assert.equal(detail.cwd, process.cwd().replace(process.env.HOME!, "~"), "abbreviated as the listings do");
	assert.deepEqual(detail.stdout, ["out", "::monitor-blocked:: Deploy? [y/n]"], "the log as it is, marker included");
	assert.deepEqual(detail.stderr, ["err"]);
	assert.equal(h.rt.detailLines("mon-9"), undefined, "an unknown id has no detail");
});

test("the notice budget: lines the overflow cap dropped are the job's dropped count, one counter in the widget", { timeout: 20_000 }, async () => {
	const h = harness();
	h.start("seq 1 600; sleep 30", { description: "chatty" }); // well over the 200-line cap within one flush
	await waitFor(() => h.events().length > 0, "an events notice");
	const dropped = h.rt.widgetJobs().reduce((sum, job) => sum + job.dropped, 0);
	assert.ok(dropped > 0, "the cap dropped lines");
	const last = renderWidget(h.rt.widgetJobs(), Date.now(), 80).at(-1)!;
	assert.match(last, new RegExp(`^\\+${dropped} dropped \\(overflow\\)$`));
	await sleep(50);
});

test("the explorer reloads the registry first (NUT-240): a job another runtime started on the same jobs.json is in explorerJobs()", { timeout: 20_000 }, async () => {
	const a = harness();
	const b = harness({ logDirectory: a.dir }); // the same registry file, seen from another runtime
	assert.deepEqual(b.rt.explorerJobs().map((job) => job.id), [], "nothing yet");
	a.start("echo hi; sleep 30", { description: "theirs" });
	await waitFor(() => a.rt.widgetJobs().length === 1, "the job recorded");
	assert.deepEqual(b.rt.explorerJobs().map((job) => [job.id, job.description]), [["mon-1", "theirs"]], "the other runtime's job, without a tool call in between");
	a.rt.stop({ taskId: "all" });
	await waitGone(a);
});
