import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { after, type TestContext } from "node:test";

import { notBlocked } from "../src/blocked.ts";
import { formatFooter, type FooterLine } from "../src/footer.ts";
import { FooterController } from "../src/footer-controller.ts";
import { groupAlive } from "../src/job.ts";
import type { JobRecord } from "../src/jobs.ts";
import { resolveWatchPolicy } from "../src/policy.ts";
import { logPaths } from "../src/paths.ts";
import { parse, REGISTRY_FILE_NAME } from "../src/registry-file.ts";
import type { MonitorRuntimeOptions } from "../src/runtime.ts";
import { harness, teardown, waitFor, type Harness } from "./helpers.ts";

/**
 * List-time liveness: a `running` job this runtime holds no process handle
 * for — one another runtime started, or one whose handle went with a
 * shutdown — is checked against the process table whenever it is listed
 * (`monitor_list`, `/monitors`, `/monitors <id>`) and on every footer
 * refresh; a dead one is recorded `exited(unknown)` once, through the path
 * the session start uses. Two runtimes share one registry directory (the
 * same `jobs.json`); every process group created is recorded and killed on
 * `teardown()`.
 */
after(teardown);

/** A second runtime over the first one's registry: another pi session, or the next one. */
function second(first: Harness, overrides: Partial<MonitorRuntimeOptions> = {}): Harness {
	return { ...harness({ logDirectory: first.dir, ...overrides }), dir: first.dir };
}

const onDisk = (h: Harness, id: string) => parse(readFileSync(join(h.dir, REGISTRY_FILE_NAME), "utf8"))?.jobs.find((job) => job.id === id);

/**
 * A job that ended while nobody held it: runtime A started it and shut down
 * with it alive, runtime B (over the same registry) reconciled while it still
 * ran — the last reconcile, as far as B is concerned — and then it ended on
 * its own. B has not listed anything since.
 */
async function diedUnwatched(): Promise<{ b: Harness; pgid: number }> {
	const a = harness();
	a.start("sleep 0.7", { description: "short", persistent: true }); // mon-1
	const pgid = a.rt.jobs.get("mon-1")!.pgid;
	a.rt.shutdown(); // A's session ends: the job goes on and nobody holds it
	const b = second(a);
	b.rt.reconcile();
	assert.equal(b.rt.jobs.get("mon-1")!.state, "running", "the reconcile saw it alive");
	await waitFor(() => (groupAlive(pgid) ? undefined : true), "the job to die on its own", 6_000);
	return { b, pgid };
}

/**
 * `process.kill` as a recording pass-through for the rest of the test
 * (restored by the runner): what a liveness check costs is one `kill(-pgid, 0)`
 * per job, and nothing else in these windows signals.
 */
function recordKills(t: TestContext): [number, string | number | undefined][] {
	const calls: [number, string | number | undefined][] = [];
	const original = process.kill;
	t.mock.method(process, "kill", (pid: number, signal?: string | number) => {
		calls.push([pid, signal]);
		return original.call(process, pid, signal);
	});
	return calls;
}

test("a job that ended while nobody watched is `exited(unknown)` in the next monitor_list — not `running` until the next session start — and on disk", { timeout: 20_000 }, async () => {
	const { b, pgid } = await diedUnwatched();
	assert.equal(groupAlive(pgid), false, "the process is gone");
	const listed = b.rt.list();
	assert.match(listed.text, /^- mon-1 \[bash\] short — exit unknown after \d+s, watch ended\(detached\)$/m, `the listing tells the truth — got: ${listed.text}`);
	assert.match(listed.text, /\n[A-Z][^\n]*checked when listed[^\n]*\.$/, "and says that a job of another session is checked when listed or attached");
	const job = b.rt.jobs.get("mon-1")!;
	assert.equal(job.state, "exited");
	assert.deepEqual(job.exit, { code: null, signal: null });
	assert.ok(job.endedAt !== undefined && job.endedAt >= job.startedAt);
	assert.equal(onDisk(b, "mon-1")?.state, "exited", "recorded in jobs.json by the listing itself");
	assert.deepEqual(onDisk(b, "mon-1")!.exit, { code: null, signal: null });
});

test("once, not on every call after that: the recorded job is not checked again — no kill(0), no re-stamp — by list, /monitors, the detail or the footer", { timeout: 20_000 }, async (t) => {
	const { b } = await diedUnwatched();
	b.rt.list();
	const job = b.rt.jobs.get("mon-1")!;
	assert.equal(job.state, "exited", "precondition: the listing above recorded it");
	const stamps = [job.endedAt, job.updatedAt];
	const kills = recordKills(t);
	b.rt.list();
	b.rt.lines();
	b.rt.detail("mon-1");
	b.rt.footerJobs();
	assert.deepEqual(kills, [], "nothing left to check: the record left `running`");
	assert.deepEqual([job.endedAt, job.updatedAt], stamps, "the outcome is not re-stamped");
});

test("the owner's exit code survives another session's tick: B holds the handle and records `exit 0`, A (no handle, stale `running`) finds the job dead on its footer tick — it must not overwrite the code with `unknown`", { timeout: 20_000 }, async () => {
	const b = harness();
	b.start("sleep 0.5", { description: "owned", persistent: true }); // mon-1: B's handle
	const pgid = b.rt.jobs.get("mon-1")!.pgid;
	const a = second(b);
	a.rt.reconcile(); // A's memory: running, no handle — and no reload after this
	assert.equal(a.rt.jobs.get("mon-1")!.state, "running");
	await waitFor(() => (b.rt.jobs.get("mon-1")?.state === "exited" ? true : undefined), "B's handle to record the exit");
	assert.equal(groupAlive(pgid), false);
	assert.deepEqual(onDisk(b, "mon-1")!.exit, { code: 0, signal: null }, "the owner's code is on disk");
	a.rt.footerJobs(); // A's tick: nothing reloaded, the record in memory still says running, the process is gone
	assert.deepEqual(onDisk(b, "mon-1")!.exit, { code: 0, signal: null }, "A's tick left the owner's exit code alone on disk");
	assert.equal(onDisk(b, "mon-1")!.state, "exited");
	assert.deepEqual(a.rt.jobs.get("mon-1")!.exit, { code: 0, signal: null }, "and A's memory now carries the owner's truth, not an unknown exit");
});

test("the footer's refresh tick finds it by itself: with no tool call at all the line goes from `running` to `exit unknown`, and the record follows", { timeout: 20_000 }, async () => {
	const a = harness();
	a.start("sleep 0.7", { description: "short", persistent: true }); // mon-1
	a.rt.shutdown();
	const b = second(a);
	b.rt.reconcile();
	const shown: (FooterLine | undefined)[] = [];
	const footer = new FooterController({
		render: () => {
			const source = b.rt.footerJobs();
			return formatFooter(source.jobs, Date.now(), { elsewhere: source.elsewhere });
		},
		sink: { set: (line) => shown.push(line), clear: () => shown.push(undefined) },
		intervalMs: 20,
	});
	footer.start();
	try {
		assert.equal(shown.at(-1)?.text, "monitor 1 running · mon-1 short 0s");
		await waitFor(() => (shown.at(-1)?.text === "monitor 0 running · mon-1 short exit unknown" ? true : undefined), "the tick to record the death", 6_000);
		assert.equal(onDisk(b, "mon-1")?.state, "exited", "the tick recorded it on disk too");
	} finally {
		footer.stop();
	}
});

test("`/monitors <id>` and the `/monitors` lines find it too", { timeout: 20_000 }, async () => {
	const { b } = await diedUnwatched();
	assert.match(b.rt.detail("mon-1").text, /^mon-1 \(short\) — exit unknown after \d+s · last 30 lines\n/, "the detail of the job");
	assert.equal(b.rt.detail("mon-1").details.found, true);
	assert.match(b.rt.lines()[0], /^- mon-1 \[bash\] short — exit unknown after \d+s, watch ended\(detached\) · 0 events · /);
});

/**
 * Two jobs A started and shut down on (running, no handle anywhere) that B
 * reconciled, plus two of B's own: one that already exited (`echo hi`, its
 * exit code recorded by its handle) and one still running (`sleep 30`, a
 * handle in B). What the per-surface cost is counted over.
 */
async function twoDetachedAndTwoOwn(): Promise<{ b: Harness; pgids: number[] }> {
	const a = harness();
	a.start("sleep 30", { description: "one", persistent: true }); // mon-1
	a.start("sleep 30", { description: "two", persistent: true }); // mon-2
	const pgids = ["mon-1", "mon-2"].map((id) => -a.rt.jobs.get(id)!.pgid);
	a.rt.shutdown();
	const b = second(a);
	b.rt.reconcile();
	b.start("echo hi", { description: "own", persistent: true }); // mon-3: B's own, exited — its handle's code
	b.start("sleep 30", { description: "mine", persistent: true }); // mon-4: B's own, running — a handle in B
	await waitFor(() => (b.rt.jobs.get("mon-3")!.state === "exited" ? true : undefined), "B's own job to exit");
	return { b, pgids };
}

test("a job with a live handle keeps its handle's truth: B's own job reads `exit 0` (the handle's code, never `unknown`) and a running job with a handle is never probed — only the two handle-less running ones cost a kill(-pgid, 0)", { timeout: 20_000 }, async (t) => {
	const { b, pgids } = await twoDetachedAndTwoOwn();
	assert.match(b.rt.list().text, /^- mon-3 \[bash\] own — exit 0 after \d+s, watch ended\(exit\)$/m, "the exit code is the handle's, not `unknown`");
	const kills = recordKills(t);
	b.rt.list();
	assert.deepEqual(kills, [[pgids[0], 0], [pgids[1], 0]], "one probe per handle-less running job, none for mon-4 (running, with a handle)");
	assert.deepEqual(b.rt.footerJobs().jobs.map((job) => [job.id, job.state]), [["mon-1", "running"], ["mon-2", "running"], ["mon-4", "running"], ["mon-3", "exited"]], "running first, in start order");
});

test("each running job without a handle costs exactly one kill(-pgid, 0) per monitor_list, per /monitors call, per detail and per footer tick — nothing more", { timeout: 20_000 }, async (t) => {
	const { b, pgids } = await twoDetachedAndTwoOwn();
	const kills = recordKills(t);
	for (const call of [() => b.rt.list(), () => b.rt.lines(), () => b.rt.detail("mon-1"), () => b.rt.detail("mon-3"), () => b.rt.footerJobs()]) {
		const before = kills.length;
		call();
		assert.deepEqual(kills.slice(before), [[pgids[0], 0], [pgids[1], 0]], `exactly one signal-0 probe per handle-less running job — got ${JSON.stringify(kills.slice(before))}`);
	}
});

test("the footer tick does not reload jobs.json: a job another session started since is in neither half of the footer until this session's next monitor_list", { timeout: 20_000 }, async () => {
	const a = harness();
	a.start("sleep 30", { description: "one", persistent: true }); // mon-1
	a.rt.shutdown();
	const b = second(a);
	b.rt.reconcile();
	second(a).start("sleep 30", { description: "third", persistent: true }); // mon-2: on disk, not in B's memory
	let source = b.rt.footerJobs();
	assert.deepEqual(source.jobs.map((job) => job.id), ["mon-1"]);
	assert.equal(source.elsewhere, 0, "a tick does not reload jobs.json: mon-2 is in neither half");
	assert.match(b.rt.list().text, /^- mon-2 \[bash\] third — running \d+s/m, "the next monitor_list reloads it");
	source = b.rt.footerJobs();
	assert.deepEqual(source.jobs.map((job) => job.id), ["mon-1", "mon-2"], "and from then on the tick shows it");
});

test("a jobs.json that is not a registry is neither moved aside nor rewritten by a tick (a read would make it `.corrupt`); the tick still probes the one job it holds nothing for", { timeout: 20_000 }, async (t) => {
	const a = harness();
	a.start("sleep 30", { description: "one", persistent: true }); // mon-1
	const pgid = -a.rt.jobs.get("mon-1")!.pgid;
	a.rt.shutdown();
	const b = second(a);
	b.rt.reconcile();
	const file = join(b.dir, REGISTRY_FILE_NAME);
	writeFileSync(file, "{ not a registry");
	const kills = recordKills(t);
	const source = b.rt.footerJobs();
	assert.deepEqual(kills, [[pgid, 0]], "one probe for the one job it holds nothing for");
	assert.equal(readFileSync(file, "utf8"), "{ not a registry", "not rewritten");
	assert.ok(!existsSync(`${file}.corrupt`), "not even read: a read moves a corrupt file aside");
	assert.deepEqual(source.jobs.map((job) => job.id), ["mon-1"], "and still shown from memory");
});

test("a running record with no usable pgid (0, negative, not an integer, beyond a pid's range, absent) is left alone by every listing — never a false `exited`", { timeout: 20_000 }, () => {
	const h = harness();
	const now = Date.now();
	const record = (id: string, pgid: number): JobRecord => ({ id, description: "legacy", command: "sleep 30", cwd: process.cwd(), pid: pgid, pgid, startedAt: now - 5_000, state: "running", exit: undefined, endedAt: undefined, logs: logPaths(h.dir, id), policy: resolveWatchPolicy({}), blocked: notBlocked(), watch: { status: "ended", reason: "detached" } });
	h.rt.jobs.add(record("mon-1", 0));
	h.rt.jobs.add(record("mon-2", -5));
	h.rt.jobs.add(record("mon-3", 1.5));
	h.rt.jobs.add(record("mon-5", 2 ** 31)); // an integer `kill` refuses
	const absent = record("mon-4", 7);
	delete (absent as { pgid?: number }).pgid;
	h.rt.jobs.add(absent);
	const states = () => h.rt.jobs.list().map((job) => job.state);
	for (const call of [() => h.rt.list(), () => h.rt.lines(), () => h.rt.detail("mon-1"), () => h.rt.detail("mon-4"), () => h.rt.footerJobs()]) {
		call();
		assert.deepEqual(states(), ["running", "running", "running", "running", "running"]);
	}
	assert.equal(h.rt.footerJobs().jobs.length, 5, "still running, still shown");
});

test("README: a job that ended while nobody watched is recorded at the next listing or footer tick, not only at the next session start", () => {
	const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
	const section = readme.slice(readme.indexOf("## What happens across restarts"), readme.indexOf("## Development"));
	assert.match(section, /Listings check the jobs nobody holds\./);
	assert.match(section, /one `kill\(-pgid, 0\)` per such job per call/);
	assert.match(section, /the footer tick does not re-?read `jobs\.json`/);
	assert.match(section, /through the same path the reconcile uses/);
	assert.match(section, /monitor_list[\s\S]*ends with a line saying (it is |they are |so)/);
});
