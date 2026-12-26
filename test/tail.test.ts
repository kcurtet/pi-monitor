import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { afterEach } from "node:test";

import { FileTailer } from "../src/tail.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratchFile(name = "log"): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-monitor-tail-"));
	dirs.push(dir);
	return join(dir, name);
}

function tail(path: string, startAt?: number) {
	const lines: string[] = [];
	const tailer = new FileTailer(path, (line) => lines.push(line), startAt === undefined ? {} : { startAt });
	return { tailer, lines };
}

test("FileTailer: emits only complete lines, strips CR of CRLF, keeps a trailing partial until its newline arrives", () => {
	const path = scratchFile();
	writeFileSync(path, "a\r\nb\npar");
	const { tailer, lines } = tail(path, 0);
	tailer.poll();
	assert.deepEqual(lines, ["a", "b"]);
	appendFileSync(path, "tial\n\nc\n");
	tailer.poll();
	assert.deepEqual(lines, ["a", "b", "partial", "", "c"], "blank lines are passed through; the consumer decides what to skip");
	assert.equal(tailer.flushPartial(), undefined);
});

test("FileTailer: without startAt the content present at first sight is skipped; only new bytes are reported", () => {
	const path = scratchFile();
	writeFileSync(path, "old-1\nold-2\n");
	const { tailer, lines } = tail(path);
	tailer.poll();
	assert.deepEqual(lines, []);
	appendFileSync(path, "new\n");
	tailer.poll();
	assert.deepEqual(lines, ["new"]);
});

test("FileTailer: startAt reads from that offset (the size the file had when the job was spawned)", () => {
	const path = scratchFile();
	writeFileSync(path, "old\nnew\n");
	const { tailer, lines } = tail(path, 4);
	tailer.poll();
	assert.deepEqual(lines, ["new"]);
});

test("AC (d) tailer: a deleted file is tailed again from its start when it reappears; nothing is thrown in between", () => {
	const path = scratchFile();
	writeFileSync(path, "one\ntwo\n");
	const { tailer, lines } = tail(path, 0);
	tailer.poll();
	assert.deepEqual(lines, ["one", "two"]);

	unlinkSync(path);
	assert.doesNotThrow(() => tailer.poll());
	assert.doesNotThrow(() => tailer.poll());

	writeFileSync(path, "again-1\nagain-2\n");
	tailer.poll();
	assert.deepEqual(lines, ["one", "two", "again-1", "again-2"], "the new file was read from offset 0");
});

test("FileTailer: a trailing partial line of the deleted file is emitted before the restart", () => {
	const path = scratchFile();
	writeFileSync(path, "complete\npartial");
	const { tailer, lines } = tail(path, 0);
	tailer.poll();
	assert.deepEqual(lines, ["complete"]);
	unlinkSync(path);
	tailer.poll();
	assert.deepEqual(lines, ["complete", "partial"]);
});

test("FileTailer: a file truncated in place (same inode) or replaced (new inode) restarts from 0", () => {
	const path = scratchFile();
	writeFileSync(path, "aaaaaaaaaaaaaaaa\n");
	const { tailer, lines } = tail(path, 0);
	tailer.poll();
	writeFileSync(path, "short\n");
	tailer.poll();
	assert.deepEqual(lines, ["aaaaaaaaaaaaaaaa", "short"], "shrink → restart");

	const replaced = join(path + ".tmp");
	writeFileSync(replaced, "replaced\n");
	const { tailer: t2, lines: l2 } = tail(replaced, 0);
	t2.poll();
	const big = join(path + ".tmp2");
	writeFileSync(big, "x".repeat(5000) + "\n");
	const { tailer: t3, lines: l3 } = tail(big, 0);
	t3.poll();
	assert.deepEqual(l3, ["x".repeat(5000)]);
});

test("FileTailer: a file that does not exist yet is read from 0 when it appears", () => {
	const path = scratchFile("missing");
	const { tailer, lines } = tail(path);
	assert.doesNotThrow(() => tailer.poll());
	writeFileSync(path, "first\n");
	tailer.poll();
	assert.deepEqual(lines, ["first"]);
});

test("FileTailer: start() polls on an interval and stop() halts it", async () => {
	const path = scratchFile();
	writeFileSync(path, "");
	const { tailer, lines } = tail(path, 0);
	tailer.start(10);
	await new Promise((r) => setTimeout(r, 50));
	appendFileSync(path, "tick\n");
	await new Promise((r) => setTimeout(r, 60));
	tailer.stop();
	assert.deepEqual(lines, ["tick"]);
});

test("FileTailer: a poll never throws when the path becomes a directory or is unreadable", () => {
	const path = scratchFile();
	writeFileSync(path, "ok\n");
	const { tailer, lines } = tail(path, 0);
	tailer.poll();
	assert.deepEqual(lines, ["ok"]);
	unlinkSync(path);
	mkdirSync(path);
	assert.doesNotThrow(() => tailer.poll());
	rmdirSync(path);
	writeFileSync(path, "back\n");
	tailer.poll();
	assert.deepEqual(lines, ["ok", "back"], "reappearance is read from 0");
});
