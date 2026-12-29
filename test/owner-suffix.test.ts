import assert from "node:assert/strict";
import test from "node:test";

import { notBlocked } from "../src/blocked.ts";
import type { JobRecord } from "../src/jobs.ts";
import { logPaths } from "../src/paths.ts";
import { DEFAULT_TIMEOUT_MS } from "../src/policy.ts";
import { formatJobMonitorsLine, formatMonitorList, monitorListDetails } from "../src/registry.ts";

/**
 * A job that is not this session's is named with its owner in the listings
 * (NUT-186): a ` · [owner]` suffix, the shape of the ` · [dir]` one — after
 * it on `monitor_list`, after the log paths on `/monitors`. The owner is the
 * herdr pane the session runs in when it is known, else the pi session id.
 * The session is known to the formatters through the `sessionId` the runtime
 * passes (what the glue read from `ctx.sessionManager`); a runtime that knows
 * none, the session's own jobs and records without an owner keep today's lines.
 */
const T0 = 1_700_000_000_000;

function record(id: string, overrides: Partial<JobRecord> = {}): JobRecord {
	return {
		id,
		description: `job ${id}`,
		command: "sleep 30",
		cwd: "/tmp",
		pid: 100,
		pgid: 100,
		startedAt: T0,
		state: "running",
		exit: undefined,
		endedAt: undefined,
		logs: logPaths("/logs", id),
		policy: { timeoutMs: DEFAULT_TIMEOUT_MS, persistent: false, notifyOn: undefined, untilExit: false, stallMs: 0 },
		blocked: notBlocked(),
		watch: { status: "attached" },
		...overrides,
	};
}

test("NUT-186: a listing line names the owner of a job that is not this session's — ` · [pane w1:p2]` when the owner runs in herdr, ` · [session sess-c]` otherwise — after the cwd suffix on monitor_list and after the log paths on /monitors; the session's own job, a record without owner, or no session id given → today's lines; the details carry the owner", () => {
	const mine = record("mon-1", { owner: { sessionId: "sess-a", paneId: "w1:p1" } });
	const other = record("mon-2", { owner: { sessionId: "sess-b", paneId: "w1:p2" } });
	const otherNoPane = record("mon-3", { owner: { sessionId: "sess-c" } });
	const legacy = record("mon-4");
	const now = T0 + 5_000;
	assert.equal(
		formatMonitorList([mine, other, otherNoPane, legacy], [], now, undefined, undefined, "sess-a"),
		["- mon-1 [bash] job mon-1 — running 5s, watch attached", "- mon-2 [bash] job mon-2 — running 5s, watch attached · [pane w1:p2]", "- mon-3 [bash] job mon-3 — running 5s, watch attached · [session sess-c]", "- mon-4 [bash] job mon-4 — running 5s, watch attached"].join("\n"),
	);
	assert.equal(formatMonitorList([record("mon-5", { cwd: "/sessions/b", owner: { sessionId: "sess-b" } })], [], now, undefined, "/sessions/a", "sess-a"), "- mon-5 [bash] job mon-5 — running 5s, watch attached · [/sessions/b] · [session sess-b]", "another directory and another session: both suffixes, the directory first");
	assert.equal(formatJobMonitorsLine(other, 3, now, false, undefined, "sess-a"), `- mon-2 [bash] job mon-2 — running 5s, watch attached · 3 events · ${other.logs.stdout} · ${other.logs.stderr} · [pane w1:p2]`, "on /monitors the owner comes last, after the log paths");
	assert.equal(formatMonitorList([other], [], now, undefined, undefined, undefined), "- mon-2 [bash] job mon-2 — running 5s, watch attached", "a runtime that knows no session: today's lines");
	assert.equal(formatMonitorList([other], [], now, undefined, undefined, "sess-b"), "- mon-2 [bash] job mon-2 — running 5s, watch attached", "its own job: no owner suffix");
	assert.deepEqual(monitorListDetails([other, legacy], [], now).jobs.map((job) => job.owner), [{ sessionId: "sess-b", paneId: "w1:p2" }, undefined], "the details carry the owner of each job (none for a record without one)");
});
