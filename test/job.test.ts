import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

import { startJob, killJobGroup, groupAlive } from "../src/job.ts";
import { logPaths } from "../src/paths.ts";

/**
 * Real processes. Every process group a test creates is recorded and killed
 * (SIGKILL, by pgid only — never by name) on teardown; nothing else is touched.
 * Scratch dirs are likewise recorded and removed on teardown, whether a test
 * passed, failed or timed out (`after` runs regardless of the assertions).
 */
const pgids: number[] = [];
const dirs: string[] = [];
after(() => {
	for (const pgid of pgids) {
		try {
			process.kill(-pgid, "SIGKILL");
		} catch {
			// already gone
		}
	}
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function scratch(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-monitor-test-"));
	dirs.push(dir);
	return dir;
}

function ps(...args: string[]): string {
	return execFileSync("ps", args, { encoding: "utf8" });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("job: spawned detached, stdin closed, output appended to the two log files, pgid == pid", { timeout: 20_000 }, async () => {
	const dir = scratch();
	const logs = logPaths(dir, "mon-1");
	const job = startJob("echo out; echo err >&2; read x && echo 'stdin open' || echo 'stdin closed'", logs);
	pgids.push(job.pgid);
	assert.equal(job.child.stdin, null, "stdin is not a pipe");
	const exited = new Promise((r) => job.child.once("close", r));
	await exited;
	assert.equal(readFileSync(logs.stdout, "utf8"), "out\nstdin closed\n");
	assert.equal(readFileSync(logs.stderr, "utf8"), "err\n");
});

test("job: pgid of the live leader equals its pid (setsid) and children inherit it", { timeout: 20_000 }, async () => {
	const dir = scratch();
	const job = startJob("sleep 300 & sleep 300", logPaths(dir, "mon-1"));
	pgids.push(job.pgid);
	await sleep(300);
	assert.equal(ps("-o", "pgid=", "-p", String(job.pid)).trim(), String(job.pid), "the leader's pgid is its pid");
	const rows = ps("-eo", "pid=,pgid=")
		.split("\n")
		.map((l) => l.trim().split(/\s+/).map(Number))
		.filter(([pid]) => pid > 0);
	assert.equal(rows.filter(([, pgid]) => pgid === job.pgid).length, 3, "shell + two sleeps share the group");
	killJobGroup(job.pgid);
});

test("AC (a): `sleep 300 & sleep 300` — after stop no process of its group survives 6 s later", { timeout: 20_000 }, async () => {
	const dir = scratch();
	const job = startJob("sleep 300 & sleep 300", logPaths(dir, "mon-1"));
	pgids.push(job.pgid);
	await sleep(300);
	assert.ok(groupAlive(job.pgid));
	killJobGroup(job.pgid);
	await sleep(6_000);
	assert.throws(() => process.kill(-job.pgid, 0), { code: "ESRCH" }, "the whole group is gone");
	assert.equal(groupAlive(job.pgid), false);
	assert.equal(ps("-eo", "pid=,pgid=,args=").split("\n").filter((l) => new RegExp(`^\\s*\\d+\\s+${job.pgid}\\s`).test(l)).length, 0, "ps lists no process with that pgid");
});

test("job: a group that ignores SIGTERM is SIGKILLed by the escalation (gone by 6 s)", { timeout: 20_000 }, async () => {
	const dir = scratch();
	const job = startJob("trap '' TERM; sleep 300", logPaths(dir, "mon-1"));
	pgids.push(job.pgid);
	await sleep(300);
	killJobGroup(job.pgid);
	await sleep(500);
	assert.ok(groupAlive(job.pgid), "still alive right after SIGTERM (ignored)");
	await sleep(5_500);
	assert.equal(groupAlive(job.pgid), false, "SIGKILL escalation took it down");
});

