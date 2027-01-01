import assert from "node:assert/strict";
import test from "node:test";

import { MonitorsScreen, MONITORS_LIST_CAP, type ExplorerJob } from "../src/monitors-screen.ts";

/**
 * The `/monitors` explorer (NUT-240), pure: the list screen's lines, order,
 * cap and cut; the detail screen's text and scrolling; what each key does.
 */
const T0 = 1_700_000_000_000;
const S = 1000;

function job(id: string, overrides: Partial<ExplorerJob> = {}): ExplorerJob {
	return { id, description: `job ${id}`, state: "running", startedAt: T0, endedAt: undefined, lastLine: undefined, outcome: undefined, dropped: 0, question: undefined, ...overrides };
}

const NOW = T0 + 80 * S;

test("list: a live job reads `● id description · elapsed`; a blocked one its question, a stalled one `stalled`, a quiet one `quiet`", () => {
	const screen = new MonitorsScreen([job("mon-1", { description: "clock on builder A" }), job("mon-2", { state: "blocked", question: "Deploy to prod? [y/n]" }), job("mon-3", { state: "stalled" }), job("mon-4", { state: "quiet" })], NOW);
	assert.deepEqual(screen.render(80, 40).lines, ["> ● mon-2 job mon-2 · Deploy to prod? [y/n]", "  ● mon-3 job mon-3 · stalled", "  ● mon-1 clock on builder A · 1m 20s", "  ● mon-4 job mon-4 · quiet", "↑↓ move · enter open · esc close"]);
});

test("list: an ended job reads `✓ id description · exit 0 · duration`, `✗` when killed or non-zero; live first, ended newest first, nothing else on a line", () => {
	const jobs = [
		job("mon-1", { state: "ended", endedAt: T0 + 5 * S, outcome: "exit 0", startedAt: T0 - 10 * S }),
		job("mon-2", { state: "ended", endedAt: T0 + 50 * S, outcome: "exit 1", startedAt: T0 + 10 * S }),
		job("mon-3", { state: "ended", endedAt: T0 + 30 * S, outcome: "killed(ttl)", startedAt: T0 }),
		job("mon-4", { state: "stalled" }),
	];
	const lines = new MonitorsScreen(jobs, NOW).render(120, 20).lines;
	assert.deepEqual(lines, ["> ● mon-4 job mon-4 · stalled", "  ✗ mon-2 job mon-2 · exit 1 · 40s", "  ✗ mon-3 job mon-3 · killed(ttl) · 30s", "  ✓ mon-1 job mon-1 · exit 0 · 15s", "↑↓ move · enter open · esc close"]);
});

test("list: at most 20 job lines, the cursor line first (`>`), the description cut with an ellipsis to the width", () => {
	const jobs = Array.from({ length: MONITORS_LIST_CAP + 5 }, (_, i) => job(`mon-${i + 1}`, { startedAt: T0 + i * S }));
	const screen = new MonitorsScreen(jobs, NOW);
	const { lines } = screen.render(80, 40);
	assert.equal(lines.length, MONITORS_LIST_CAP + 1, "20 job lines and the footer");
	assert.equal(lines[0], "> ● mon-1 job mon-1 · 1m 20s", "the cursor is on the first line");
	assert.equal(lines[20], "↑↓ move · enter open · esc close");
	screen.press("down");
	assert.equal(screen.render(80, 40).lines[1], "> ● mon-2 job mon-2 · 1m 19s");
	screen.press("up");
	screen.press("up");
	assert.equal(screen.render(80, 40).lines[19], "> ● mon-20 job mon-20 · 1m 01s", "the cursor wraps to the last line");
	const narrow = new MonitorsScreen([job("mon-1", { description: "a description far too long for this width" })], NOW).render(30, 20).lines[0];
	assert.equal(narrow, "> ● mon-1 a descript… · 1m 20s");
	for (const line of new MonitorsScreen(jobs, NOW).render(24, 20).lines) assert.ok(Array.from(line).length <= 24, `at most 24 columns, got ${Array.from(line).length}: ${line}`);
});

test("list: a short terminal keeps the footer line and never the cursor off the window — the list scrolls like the detail (NUT-240)", () => {
	const jobs = ["a", "b", "c", "d", "e"].map((name, i) => job(`mon-${i + 1}`, { description: name, startedAt: T0 + i * S }));
	const screen = new MonitorsScreen(jobs, NOW);
	const lines = (rows: number) => screen.render(80, rows).lines;
	assert.deepEqual(lines(3), ["> ● mon-1 a · 1m 20s", "  ● mon-2 b · 1m 19s", "↑↓ move · enter open · esc close"], "3 rows: two job lines and the footer");
	for (let i = 0; i < 4; i++) screen.press("down");
	assert.deepEqual(lines(3), ["  ● mon-4 d · 1m 17s", "> ● mon-5 e · 1m 16s", "↑↓ move · enter open · esc close"], "the window follows the cursor");
	assert.equal(lines(3).at(-1), "↑↓ move · enter open · esc close");
	assert.equal(lines(12).length, 6, "a terminal that fits: every job line and the footer");
});

test("detail: the header, the cwd line, then stdout and — when non-empty — stderr under their titles", () => {
	const screen = new MonitorsScreen([job("mon-12", { description: "Clock" })], NOW);
	screen.open("mon-12", { cwd: "/home/kx/dev", description: "Clock", stdout: ["tick 1", "tick 2"], stderr: [] });
	assert.deepEqual(screen.render(80, 40).lines, ["mon-12 · Clock · running 1m 20s", "cwd /home/kx/dev", "", "stdout", "tick 1", "tick 2", "↑↓ pgup/pgdn scroll · esc back"]);
	screen.open("mon-12", { cwd: "/home/kx/dev", description: "Clock", stdout: [], stderr: ["boom"] });
	assert.deepEqual(screen.render(80, 40).lines, ["mon-12 · Clock · running 1m 20s", "cwd /home/kx/dev", "", "stdout", "", "stderr", "boom", "↑↓ pgup/pgdn scroll · esc back"]);
});

test("detail: scrolls by a line and by a page only when the content does not fit, and back keeps the list's cursor", () => {
	const jobs = [job("mon-1"), job("mon-2"), job("mon-3")];
	const screen = new MonitorsScreen(jobs, NOW);
	screen.press("down");
	screen.open("mon-2", { cwd: "/d", description: "job mon-2", stdout: Array.from({ length: 30 }, (_, i) => `line ${i + 1}`), stderr: [] });
	// 8 rows, the last one the footer: 7 content rows for 34 lines of content.
	const visible = () => screen.render(80, 8).lines.slice(0, -1);
	assert.deepEqual(visible(), ["mon-2 · job mon-2 · running 1m 20s", "cwd /d", "", "stdout", "line 1", "line 2", "line 3"]);
	screen.press("down");
	assert.deepEqual(visible(), ["cwd /d", "", "stdout", "line 1", "line 2", "line 3", "line 4"]);
	screen.press("pageDown");
	assert.deepEqual(visible(), ["line 5", "line 6", "line 7", "line 8", "line 9", "line 10", "line 11"]);
	for (let i = 0; i < 10; i++) screen.press("pageDown");
	assert.deepEqual(visible(), ["line 24", "line 25", "line 26", "line 27", "line 28", "line 29", "line 30"], "the end of the content: the window stops there, full");
	screen.press("up");
	screen.press("up");
	assert.deepEqual(visible(), ["line 22", "line 23", "line 24", "line 25", "line 26", "line 27", "line 28"]);
	for (let i = 0; i < 25; i++) screen.press("up");
	assert.deepEqual(visible(), ["mon-2 · job mon-2 · running 1m 20s", "cwd /d", "", "stdout", "line 1", "line 2", "line 3"], "never above the first line either");
	screen.press("pageUp");
	assert.deepEqual(visible(), ["mon-2 · job mon-2 · running 1m 20s", "cwd /d", "", "stdout", "line 1", "line 2", "line 3"]);
	screen.press("cancel");
	assert.equal(screen.screen, "list");
	assert.equal(screen.render(80, 40).lines[1], "> ● mon-2 job mon-2 · 1m 20s", "the cursor stays where it was");
});

test("keys: esc or q on the list closes; backspace on the detail goes back; nothing opens on an empty list", () => {
	const screen = new MonitorsScreen([], NOW);
	assert.deepEqual(screen.render(80, 40).lines, ["No monitors.", "↑↓ move · enter open · esc close"]);
	assert.equal(screen.press("confirm"), undefined);
	assert.equal(screen.press("cancel"), "closed");
	const one = new MonitorsScreen([job("mon-1")], NOW);
	assert.equal(one.press("confirm"), undefined, "enter does nothing here: open() is the one way into the detail (the glue reads the tails)");
	one.open("mon-1", { cwd: "/d", description: "job", stdout: [], stderr: [] });
	assert.equal(one.press("backspace"), "back");
	one.press("quit");
});

test("detail: open() reads the tails and starts at the top; refresh() reads them again and keeps the scroll; refresh on the list does nothing", () => {
	const screen = new MonitorsScreen([job("mon-1")], NOW);
	const tails = (n: number) => ({ cwd: "/d", description: "job", stdout: Array.from({ length: n }, (_, i) => `line ${i + 1}`), stderr: [] });
	screen.refresh(tails(30));
	assert.equal(screen.screen, "list");
	screen.open("mon-1", tails(30));
	screen.press("down");
	assert.equal(screen.render(80, 8).lines[0], "cwd /d");
	screen.refresh(tails(40));
	assert.equal(screen.render(80, 8).lines[0], "cwd /d", "the scroll stays");
	screen.press("cancel");
	screen.open("mon-1", tails(40));
	assert.equal(screen.render(80, 8).lines[0], "mon-1 · job mon-1 · running 1m 20s", "a fresh open starts at the top");
	assert.equal(one.press("quit"), "closed");
});
