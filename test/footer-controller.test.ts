import assert from "node:assert/strict";
import test from "node:test";

import { formatFooter, type FooterJob, type FooterLine, type FooterTone } from "../src/footer.ts";
import { FooterController, type FooterSink } from "../src/footer-controller.ts";

/**
 * The footer controller: renders the line through an injected sink and
 * refreshes it on an interval, but only while a job runs (the elapsed
 * times are the only thing that moves by itself).
 */
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const LINE = (text: string, running = 1): FooterLine => ({ text, segments: [{ text, tone: "dim" }], tone: "dim", running });

function recorder() {
	const calls: string[] = [];
	const sink: FooterSink = {
		set: (line) => calls.push(`set ${line.text}`),
		clear: () => calls.push("clear"),
	};
	return { calls, sink };
}

/** Polls until `probe` is true. */
async function until(probe: () => boolean, what: string, ms = 2_000): Promise<void> {
	const end = Date.now() + ms;
	while (!probe()) {
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
		await sleep(5);
	}
}

test("AC (a): an empty runtime sets nothing — start renders once, finds nothing, and arms no timer", async () => {
	const { calls, sink } = recorder();
	let renders = 0;
	const c = new FooterController({ render: () => (renders++, undefined), sink, intervalMs: 10 });
	c.start();
	assert.equal(calls.length, 0, "no status is set or cleared");
	assert.equal(c.active, false);
	await sleep(60);
	assert.equal(renders, 1, "nothing to show: no interval");
	c.stop();
	assert.deepEqual(calls, ["clear"], "stop clears anyway (idempotent shutdown)");
});

test("AC (b): the first job shows the line at once; every tick re-renders (the elapsed time moves); the last exit stops the timer", async () => {
	const { calls, sink } = recorder();
	let renders = 0;
	let line: FooterLine | undefined = undefined;
	const c = new FooterController({ render: () => (renders++, line), sink, intervalMs: 15 });
	c.start();
	assert.equal(calls.length, 0, "nothing to show yet");

	line = LINE("monitor 1 running · mon-1 build 0s");
	c.refresh(); // what the runtime reports when a job has been added
	assert.deepEqual(calls, ["set monitor 1 running · mon-1 build 0s"]);
	assert.equal(c.active, true);

	await until(() => renders >= 4, "the ticks");
	line = LINE("monitor 1 running · mon-1 build 3s");
	await until(() => calls.includes("set monitor 1 running · mon-1 build 3s"), "the 3 s line");
	const rendersAtExit = renders;

	line = LINE("monitor 0 running · mon-1 build exit 0", 0);
	await until(() => calls.includes("set monitor 0 running · mon-1 build exit 0"), "the exit line");
	await sleep(80);
	assert.equal(renders, rendersAtExit + 1, "no job running: the interval is gone after the exit was rendered");
	assert.equal(calls.at(-1), "set monitor 0 running · mon-1 build exit 0", "the outcome stays visible");
	assert.ok(!calls.includes("clear"));
});

test("the interval is unref'd (it never keeps the process alive) and a refresh after stop is harmless", () => {
	// The seam returns the real timer with its `unref` spied, so that `c.stop()` really clears it (a fake wrapper would leak the interval until exit).
	const { calls, sink } = recorder();
	const original = globalThis.setInterval;
	const timers: ReturnType<typeof setInterval>[] = [];
	let unreffed = false;
	globalThis.setInterval = ((fn: () => void, ms: number) => {
		const t = original(fn, ms);
		const realUnref = t.unref.bind(t);
		t.unref = () => {
			unreffed = true;
			realUnref();
			return t; // Node's unref() returns the timer
		};
		timers.push(t);
		return t;
	}) as unknown as typeof setInterval;
	try {
		const c = new FooterController({ render: () => LINE("x"), sink, intervalMs: 10 });
		try {
			c.refresh();
			assert.equal(timers.length, 1);
			assert.equal(unreffed, true, "unref() was called on the interval");
			assert.equal(timers[0].hasRef(), false, "the real timer is unref'd");
		} finally {
			c.stop(); // whatever was asserted above, the real interval is cleared
		}
		assert.ok(calls.includes("clear"));
		c.refresh();
		assert.equal(c.active, true, "a refresh re-activates (a job started after a stop)");
		c.stop();
		assert.equal(c.active, false);
		assert.equal(calls.filter((c) => c === "clear").length, 2, "each stop clears: the one in finally, the final one");
	} finally {
		globalThis.setInterval = original;
	}
});

test("a sink that throws in a tick never reaches uncaughtException (pi exits the session on one): the controller stops the timer and clears once", async () => {
	// The trap: an uncaught exception in the test process lands here and fails the test.
	const uncaught: unknown[] = [];
	const trap = (error: unknown) => uncaught.push(error);
	process.once("uncaughtException", trap);
	try {
		let renders = 0;
		let sets = 0;
		let clears = 0;
		const c = new FooterController({
			render: () => (renders++, LINE(`x${renders}`)),
			sink: {
				set: () => {
					if (++sets === 2) throw new Error("setStatus failed");
				},
				clear: () => {
					clears++;
				},
			},
			intervalMs: 10,
		});
		c.refresh(); // first render and set: fine, the timer is armed
		await until(() => renders >= 2, "the second render (the one that throws)");
		await sleep(80);
		assert.deepEqual(uncaught, [], "nothing escaped the tick");
		assert.equal(renders, 2, "no render after the failure: the timer is gone");
		assert.equal(clears, 1, "the status was cleared once");
		assert.equal(c.active, false);
	} finally {
		process.removeListener("uncaughtException", trap);
	}
});

test("AC (a) again: when the last job leaves the source, refresh() clears the status and stops the timer (no tick afterwards); a job coming back re-arms it", async () => {
	// With the real formatter as the source: an empty job list is "nothing to show".
	const { calls, sink } = recorder();
	const job: FooterJob = { id: "mon-1", description: "build", startedAt: 0, endedAt: undefined, state: "running", exit: undefined, blocked: false, stalled: false };
	let jobs: FooterJob[] = [job];
	let renders = 0;
	const cleared: unknown[] = [];
	const original = globalThis.clearInterval;
	globalThis.clearInterval = ((timer: unknown) => {
		cleared.push(timer);
		original(timer as Parameters<typeof clearInterval>[0]);
	}) as typeof clearInterval;
	try {
		const c = new FooterController({ render: () => (renders++, formatFooter(jobs, 0)), sink, intervalMs: 10 });
		c.refresh();
		assert.equal(calls[0], "set monitor 1 running · mon-1 build 0s");
		assert.equal(c.active, true);

		const rendersBefore = renders;
		jobs = [];
		c.refresh();
		assert.deepEqual(calls, ["set monitor 1 running · mon-1 build 0s", "clear"], "cleared once");
		assert.equal(c.active, false);
		assert.equal(cleared.length, 1, "the interval was cleared");
		await sleep(80);
		assert.equal(renders, rendersBefore + 1, "no tick after the clear: the timer is gone");

		jobs = [job];
		c.refresh();
		assert.equal(c.active, true);
		await until(() => renders >= rendersBefore + 4, "the ticks again");
		assert.equal(calls.at(-1), "set monitor 1 running · mon-1 build 0s");
		c.stop();
	} finally {
		globalThis.clearInterval = original;
	}
});

test("the sink receives the whole line, so the glue can colour each segment with its tone", () => {
	const seen: FooterLine[] = [];
	const c = new FooterController<FooterLine>({
		render: () => ({ text: "monitor 1 running · ⛔ mon-1 x 0s", segments: [{ text: "monitor 1 running", tone: "dim" }, { text: " · ⛔ mon-1 x 0s", tone: "error" }], tone: "error", running: 1 }),
		sink: { set: (line) => seen.push(line), clear: () => {} },
	});
	c.refresh();
	c.stop();
	assert.deepEqual(seen.map((l) => l.segments.map((s) => s.tone as FooterTone)), [["dim", "error"]]);
	assert.deepEqual(seen[0].text, "monitor 1 running · ⛔ mon-1 x 0s");
});

test("any line shape with a `running` count, and a timer of its own rule: the widget ticks while an ended job lingers (running 0) and stops when nothing is shown", async () => {
	type WidgetLine = { lines: string[]; running: number };
	const calls: string[] = [];
	let renders = 0;
	let shown: WidgetLine | undefined = { lines: ["● mon-1 build · ended exit 0 · ran 12s"], running: 0 };
	const c = new FooterController<WidgetLine>({
		render: () => (renders++, shown),
		sink: { set: (line) => calls.push(`set ${line.lines.join(" | ")}`), clear: () => calls.push("clear") },
		intervalMs: 10,
		needsTimer: () => true, // a shown widget always has something that moves: an age, or an ended job about to leave
	});
	c.start();
	assert.deepEqual(calls, ["set ● mon-1 build · ended exit 0 · ran 12s"]);
	await until(() => renders >= 4, "the ticks while nothing runs");
	shown = undefined;
	c.refresh();
	assert.deepEqual(calls.at(-1), "clear");
	const before = renders;
	await sleep(80);
	assert.equal(renders, before, "nothing shown: the timer is gone");
	c.stop();
});
