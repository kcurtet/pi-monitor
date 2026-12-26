import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { formatFooter } from "../src/footer.ts";
import { groupAlive } from "../src/job.ts";
import { renderNotice, STALLED_HINT } from "../src/notice.ts";
import { logPaths } from "../src/paths.ts";
import { MonitorRuntime, type MonitorRuntimeOptions, type MonitorStartParams } from "../src/runtime.ts";
import type { Notice } from "../src/watch-core.ts";

/**
 * Shared by the quiet-watch test files (ticket #7: `notifyOn`, `untilExit`,
 * the debounce with a max-wait, `stallMs`): a harness over the Node-only
 * runtime with real processes — the same operations the tools call. It holds
 * no tests, but `node --test` still runs it (Node 24's default pattern covers
 * every `.ts` under a `test/` directory, so it shows up as `test/helpers.ts`
 * with 0 tests — harmless, not counted); typechecked with the rest.
 * Every process group created is recorded and killed on `teardown()` (SIGKILL,
 * by pgid only — never by name); the test files share no state, so they run
 * in parallel, one process each. Timing assertions leave margins for a loaded
 * machine.
 */
const pgids: number[] = [];
const dirs: string[] = [];
/** Every runtime the harnesses built: a teardown shuts them down first, so no late `close` of a killed job writes `jobs.json` back into a directory that was just removed. */
const runtimes: MonitorRuntime[] = [];
/** Kills every process group the tests created (SIGKILL, by pgid only — never by name), shuts every runtime down (inert from then on) and removes their log directories. Each test file registers it with `after(teardown)`. */
export function teardown(): void {
	for (const rt of runtimes) {
		try {
			rt.shutdown();
		} catch {
			// a teardown never throws
		}
	}
	for (const pgid of pgids) {
		if (pgid <= 0) continue;
		try {
			process.kill(-pgid, "SIGKILL");
		} catch {
			// already gone
		}
	}
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
}

/** Registers a runtime built outside `harness()` for the teardown (its `shutdown()` before the directories go). */
export function track(rt: MonitorRuntime): MonitorRuntime {
	runtimes.push(rt);
	return rt;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Polls `probe` every 20 ms until it yields something other than `undefined`/`false` (both mean "not yet"). */
export async function waitFor<T>(probe: () => T | undefined | false, what: string, timeoutMs = 10_000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = probe();
		if (value !== undefined && value !== false) return value;
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await sleep(20);
	}
}

export interface Recorded extends Notice {
	text: string;
	at: number;
}

export interface Harness {
	rt: MonitorRuntime;
	notices: Recorded[];
	dir: string;
	/** Notices that are neither final nor blocked/stalled: the `events` batches. */
	events(): Recorded[];
	finals(): Recorded[];
	stalled(): Recorded[];
	/** What `monitor` does, recording the job's pgid for teardown. */
	start(command: string, params?: Omit<MonitorStartParams, "command" | "description"> & { description?: string }): ReturnType<MonitorRuntime["start"]>;
	stopAll(): Promise<void>;
}

export function harness(overrides: Partial<MonitorRuntimeOptions> = {}): Harness {
	const dir = mkdtempSync(join(tmpdir(), "pi-monitor-rt-"));
	dirs.push(dir);
	const notices: Recorded[] = [];
	const rt = track(new MonitorRuntime({
		deliver: (notice) => notices.push({ ...notice, at: Date.now(), text: renderNotice(notice.watch, notice.lines, notice.isFinal, notice.reason, { question: notice.question, silentMs: notice.silentMs }) }),
		logDirectory: dir,
		pollMs: 25,
		flushMs: 80,
		...overrides,
	}));
	return {
		rt,
		notices,
		dir,
		events: () => notices.filter((n) => !n.isFinal && n.reason === undefined),
		finals: () => notices.filter((n) => n.isFinal),
		stalled: () => notices.filter((n) => n.reason === "stalled"),
		start: (command, params = {}) => {
			const result = rt.start({ command, description: params.description ?? "desc", ...params });
			const pgid = rt.jobs.get(result.details.taskId)?.pgid ?? 0;
			if (pgid > 0) pgids.push(pgid);
			return result;
		},
		stopAll: async () => {
			const running = rt.jobs.running();
			rt.stop({ taskId: "all" });
			await Promise.all(running.map((job) => waitFor(() => (groupAlive(job.pgid) ? undefined : true), `group ${job.pgid} to be gone`, 6_000)));
		},
	};
}

export const stdoutLog = (h: Harness, id = "mon-1") => readFileSync(logPaths(h.dir, id).stdout, "utf8");

export async function waitGone(h: Harness, id = "mon-1"): Promise<void> {
	const pgid = h.rt.jobs.get(id)!.pgid;
	await waitFor(() => (groupAlive(pgid) ? undefined : true), `group ${pgid} to be gone`, 6_000);
}

export const jobState = (h: Harness, id = "mon-1") => h.rt.jobs.get(id)!;
/** The stalled flag as the runtime exposes it: the watch's (a policy), read through the footer source — the same the list and /monitors derive from. */
export const stalledFlag = (h: Harness, id = "mon-1") => h.rt.footerJobs().jobs.find((job) => job.id === id)?.stalled ?? false;

