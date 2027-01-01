import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

/**
 * The `/monitors` explorer's glue (NUT-240) in a fake ctx: the component is
 * created per call with `blocked`, shows the list, opens the detail on
 * enter, goes back on escape and closes without a notification; no UI
 * (print / JSON), an empty registry and an unknown id fall back to one
 * notification each.
 */
await register(new URL("./pi-packages.ts", import.meta.url));
const { matchesKey } = await import("@earendil-works/pi-tui");

const dirs = [mkdtempSync(join(tmpdir(), "pi-monitor-explorer-"))];
process.env.PI_CODING_AGENT_DIR = dirs[0];
let evaluations = 0;
const pgids: number[] = [];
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

type Component = { render(width: number): string[]; handleInput(data: string): void; invalidate(): void };
type Keybindings = { matches(data: string, action: string): boolean };

interface Shown {
	component: Component;
	options: { blocked?: { kind: string; message: string } } | undefined;
	/** The actions pi's keybindings answer for `data`: the fake names every action by itself (`"tui.select.up"` is the data). */
	keybindings: Keybindings;
	done(result: unknown): void;
}

function fakeSession(hasUI = true, mode = "tui") {
	const tools = new Map<string, { execute: (...args: unknown[]) => Promise<{ content: unknown; details: unknown }> }>();
	const notifications: { text: string; type: string | undefined }[] = [];
	const shown: Shown[] = [];
	const widgets: (string[] | undefined)[] = [];
	const rows = { value: 24 };
	const ctx = {
		hasUI,
		mode,
		sessionManager: { getSessionId: () => "session-explorer" },
		ui: {
			setStatus() {},
			setWidget(_key: string, lines: string[] | undefined) {
				widgets.push(lines);
			},
			notify(text: string, type?: string) {
				notifications.push({ text, type });
			},
			theme: { fg: (tone: string, text: string) => `<${tone}>${text}</>` },
			custom: async (factory: (...args: unknown[]) => Component, options?: Shown["options"]) => {
				const keybindings: Keybindings = { matches: (data, action) => data === action };
				const component = factory({ requestRender() {}, terminal: { get rows() { return rows.value; }, get columns() { return 80; } } }, { fg: (tone: string, text: string) => `<${tone}>${text}</>` }, keybindings, () => {}) as Component;
				shown.push({ component, options, keybindings, done: () => {} });
				return undefined;
			},
		},
	} as unknown as ExtensionContext;
	const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
	const handlers = new Map<string, ((event: unknown, ctx: unknown) => unknown)[]>();
	const api = {
		registerTool: (tool: { name: string; execute: (...args: unknown[]) => Promise<{ content: unknown; details: unknown }> }) => {
			tools.set(tool.name, { execute: tool.execute });
		},
		registerCommand: (name: string, command: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
			commands.set(name, command);
		},
		on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
			return () => {};
		},
		sendMessage() {},
	} as unknown as ExtensionAPI;
	return {
		api,
		ctx,
		shown,
		notifications,
		widgets,
		rows,
		monitors: (args = "") => commands.get("monitors")!.handler(args, ctx),
		/** pi's `session_start`: starts the footer and the widget as in a live session. */
		start: () => {
			for (const handler of handlers.get("session_start") ?? []) handler({ type: "session_start", reason: "startup" }, ctx);
		},
		call: async (name: string, params: Record<string, unknown>) => {
			const result = await tools.get(name)!.execute("call", params, undefined, undefined, ctx);
			return { text: (result.content as { text: string }[]).map((part) => part.text).join("\n"), details: result.details as { taskId: string; pgid: number } };
		},
	};
}

async function load(): Promise<(pi: ExtensionAPI) => void> {
	const dir = mkdtempSync(join(tmpdir(), "pi-monitor-explorer-"));
	dirs.push(dir);
	process.env.PI_CODING_AGENT_DIR = dir;
	const { default: factory } = await import(`../index.ts?explorer-test=${++evaluations}`);
	return factory as unknown as (pi: ExtensionAPI) => void;
}

/** The key data pi's parser hands a component for each key (what `matchesKey` and the keybindings see). */
const KEYS = { up: "tui.select.up", down: "tui.select.down", enter: "tui.select.confirm", escape: "tui.select.cancel", pageDown: "tui.select.pageDown", backspace: "\x7f", q: "q" };
assert.ok(matchesKey(KEYS.backspace, "backspace"), "the backspace data is the one pi-tui matches");
assert.ok(matchesKey(KEYS.q, "q"));

async function withJob() {
	const factory = await load();
	const session = fakeSession();
	factory(session.api);
	const started = await session.call("monitor", { command: "echo hello; sleep 30", description: "clock" });
	pgids.push(started.details.pgid);
	await new Promise((r) => setTimeout(r, 300));
	return session;
}

test("no jobs → one notification «No monitors.», no component", async () => {
	const factory = await load();
	const session = fakeSession();
	factory(session.api);
	await session.monitors();
	assert.deepEqual(session.notifications, [{ text: "No monitors.", type: "info" }]);
	assert.equal(session.shown.length, 0);
});

test("the list opens blocked on `monitors`, enter shows the detail, escape goes back, escape again closes and nothing is printed", { timeout: 20_000 }, async () => {
	const session = await withJob();
	await session.monitors();
	assert.equal(session.shown.length, 1);
	const { component, options } = session.shown[0];
	assert.deepEqual(options?.blocked, { kind: "question", message: "monitors" });
	const list = component.render(80);
	assert.match(list[0], /^> ● mon-1 clock · \d+s$/);
	assert.equal(list.at(-1), "<dim>↑↓ move · enter open · esc close</>", "the footer line alone is painted, dim");
	for (const line of list) assert.doesNotMatch(line, /\[bash\]|watch |events|\.log/, `nothing else on a line: ${line}`);
	component.handleInput(KEYS.enter);
	const detail = component.render(80);
	assert.equal(detail[0], "mon-1 · clock · running 0s", "the job lines carry no colour");
	assert.equal(detail.at(-1), "<dim>↑↓ pgup/pgdn scroll · esc back</>");
	assert.match(detail[1], /^cwd \/|^cwd ~/);
	assert.ok(detail.includes("stdout"), "the stdout title");
	assert.ok(detail.includes("hello"), "the tail");
	component.handleInput(KEYS.escape);
	assert.equal(component.render(80)[0], list[0], "back on the list, same line");
	component.handleInput(KEYS.escape);
	assert.deepEqual(session.notifications, [], "closing prints nothing");
});

test("/monitors <id> opens the detail directly; an unknown id is one notification and no component", { timeout: 20_000 }, async () => {
	const session = await withJob();
	await session.monitors("mon-1");
	assert.match(session.shown[0].component.render(80)[0], /^mon-1 · clock · /);
	await session.monitors("mon-9");
	assert.equal(session.shown.length, 1);
	assert.equal(session.notifications.length, 1);
	assert.match(session.notifications[0].text, /^No job with taskId mon-9/);
});

test("no UI (print / JSON) → today's text, unchanged, and no component", { timeout: 20_000 }, async () => {
	const factory = await load();
	const session = fakeSession(false);
	factory(session.api);
	const started = await session.call("monitor", { command: "echo hi; sleep 30", description: "clock" });
	pgids.push(started.details.pgid);
	await new Promise((r) => setTimeout(r, 300));
	await session.monitors();
	assert.equal(session.shown.length, 0);
	assert.match(session.notifications[0].text, /^- mon-1 \[bash\] clock — .* · \d+ events · /);
});

test("rpc mode with a UI (hasUI true) takes the text path too: only mode tui opens the explorer", { timeout: 20_000 }, async () => {
	const factory = await load();
	const session = fakeSession(true, "rpc");
	factory(session.api);
	const started = await session.call("monitor", { command: "echo hi; sleep 30", description: "clock" });
	pgids.push(started.details.pgid);
	await new Promise((r) => setTimeout(r, 300));
	await session.monitors();
	assert.equal(session.shown.length, 0);
	assert.match(session.notifications[0].text, /^- mon-1 \[bash\] clock — /);
});

test("a short terminal: the widget's lines above are taken from the explorer's rows, and the footer line stays visible (12 rows, 5 live jobs)", { timeout: 20_000 }, async () => {
	const factory = await load();
	const session = fakeSession();
	factory(session.api);
	session.start();
	for (let i = 1; i <= 5; i++) {
		const started = await session.call("monitor", { command: "sleep 30", description: `job ${i}`, persistent: true });
		pgids.push(started.details.pgid);
	}
	await new Promise((r) => setTimeout(r, 300)); // the widget renders its five lines
	assert.equal(session.widgets.at(-1)?.length, 5, "the widget shows one line per job");
	session.rows.value = 16;
	await session.monitors();
	const { component } = session.shown[0];
	const lines = () => component.render(80);
	assert.equal(lines().length, 3, "16 rows − pi's 8 − the widget's 5 = 3: two job lines and the footer");
	assert.match(lines()[0], /^> ● mon-\d job \d · /);
	assert.equal(lines().at(-1), "<dim>↑↓ move · enter open · esc close</>", "the footer line is never clipped");
	for (let i = 0; i < 4; i++) component.handleInput(KEYS.down);
	assert.match(lines()[1], /^> ● mon-\d job 5 · /, "the cursor reached the last job inside the window");
	assert.equal(lines().at(-1), "<dim>↑↓ move · enter open · esc close</>");
});

test("enter on the detail refreshes its tails (read again, no live follow)", { timeout: 20_000 }, async () => {
	const factory = await load();
	const session = fakeSession();
	factory(session.api);
	const started = await session.call("monitor", { command: "echo one; sleep 0.5; echo two; sleep 30", description: "slow" });
	pgids.push(started.details.pgid);
	await new Promise((r) => setTimeout(r, 250)); // `one` on disk
	session.rows.value = 14; // 14 − 8 = 6 rows: the footer and 5 content rows — 4 fixed lines and one of the tail, so it scrolls
	await session.monitors("mon-1");
	const { component } = session.shown[0];
	const visible = () => component.render(80).slice(0, -1);
	assert.deepEqual(visible(), ["mon-1 · slow · running 0s", "cwd ~/.local/share/herdr/worktrees/pi-monitor/nut-240", "", "stdout", "one"]);
	await new Promise((r) => setTimeout(r, 900));
	assert.equal(visible().at(-1), "one", "no live follow: the tail is the one read at the opening");
	component.handleInput(KEYS.enter);
	assert.deepEqual(visible(), ["mon-1 · slow · running 0s", "cwd ~/.local/share/herdr/worktrees/pi-monitor/nut-240", "", "stdout", "one"], "refreshed: the content is 6 lines now, still from the top");
	component.handleInput(KEYS.pageDown);
	assert.equal(visible()[0], "cwd ~/.local/share/herdr/worktrees/pi-monitor/nut-240", "scrolled by a line");
	component.handleInput(KEYS.enter);
	assert.deepEqual(visible(), ["cwd ~/.local/share/herdr/worktrees/pi-monitor/nut-240", "", "stdout", "one", "two"], "the tails re-read; the scroll kept where it was");
});

test("the detail scrolls when it does not fit: down a line, page down a page, backspace back", { timeout: 20_000 }, async () => {
	const factory = await load();
	const session = fakeSession();
	factory(session.api);
	const started = await session.call("monitor", { command: "seq 1 40; sleep 30", description: "many" });
	pgids.push(started.details.pgid);
	await new Promise((r) => setTimeout(r, 400));
	session.rows.value = 8;
	await session.monitors("mon-1");
	const { component } = session.shown[0];
	const visible = () => component.render(80).slice(0, -1).join("|");
	const top = visible();
	component.handleInput(KEYS.down);
	assert.notEqual(visible(), top);
	assert.match(component.render(80).at(-1)!, /scroll · esc back/);

	const afterLine = visible();
	component.handleInput(KEYS.pageDown);
	assert.notEqual(visible(), afterLine, "a page moves further than a line");
	component.handleInput(KEYS.backspace);
	assert.match(component.render(80)[0], /^> ● mon-1 many · /, "back on the list");
});
