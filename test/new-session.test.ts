import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import type { ExtensionAPI, ExtensionContext, SessionShutdownEvent, SessionStartEvent } from "@earendil-works/pi-coding-agent";

import { groupAlive } from "../src/job.ts";
import { parse, REGISTRY_FILE_NAME, type RegistryFile } from "../src/registry-file.ts";
import { waitFor } from "./helpers.ts";

/**
 * One runtime per AgentSession (issue #13). pi evaluates an extension module
 * once per process and calls its factory once per `AgentSession`: `/new`,
 * `/resume` and `/fork` shut the current session down (`session_shutdown`)
 * and start a new one (`session_start`) without re-evaluating the module.
 * The glue is driven here the way pi drives it — the default export called
 * twice on the same module, the second call after the first session's
 * `session_shutdown`, each call with its own fake `ExtensionAPI` — with
 * real processes and a real registry file in a temp dir.
 *
 * The glue exposes no seams of its own, so two things are arranged here
 * instead of injected: the log directory is pi's own variable
 * `PI_CODING_AGENT_DIR` (set before the glue is imported — an unfixed glue
 * builds its runtime at module scope, and nothing here may reach `~/.pi`),
 * and the job TTL (1 min at the least) is a real `setTimeout` of the glue's
 * runtime, fired at once through the test runner's mock timers in a window
 * that contains nothing but the `monitor` call and one tick. `typebox` is
 * resolved from pi's install by `./pi-packages.ts` (pi's own loader does it
 * at run time; a plain `node` finds no `node_modules` in this checkout).
 */

/** One temp directory per test, each used as pi's agent dir (`PI_CODING_AGENT_DIR`): the registry and the logs land under it, never under `~/.pi`. */
const agentDirs = [mkdtempSync(join(tmpdir(), "pi-monitor-glue-"))];
process.env.PI_CODING_AGENT_DIR = agentDirs[0]; // a guard for anything that constructs a runtime before a test chose its own
let registryFile = "";
/** A new agent dir for the test to come: the env pi's own `logDirectory()` reads, and where this test reads the registry. */
function freshAgentDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-monitor-glue-"));
	agentDirs.push(dir);
	process.env.PI_CODING_AGENT_DIR = dir;
	registryFile = join(dir, "pi-monitor", REGISTRY_FILE_NAME);
	return dir;
}

/** Every process group started here (by pgid, never by name), killed in the `after` below. */
const pgids: number[] = [];
/** The pane this test itself runs in (herdr sets it): the pane a job's owner is labelled with is pinned per test, and restored here. */
const ownPane = process.env.HERDR_PANE_ID;
after(() => {
	if (ownPane === undefined) delete process.env.HERDR_PANE_ID;
	else process.env.HERDR_PANE_ID = ownPane;
	for (const pgid of pgids) {
		if (pgid <= 0) continue;
		try {
			process.kill(-pgid, "SIGKILL");
		} catch {
			// already gone
		}
	}
	for (const dir of agentDirs) rmSync(dir, { recursive: true, force: true });
});

await register(new URL("./pi-packages.ts", import.meta.url));

let evaluations = 0;
/** The glue as one pi process sees it: a fresh evaluation of the module per test (pi re-evaluates it only on `/reload`), over its own agent dir. */
async function loadGlue(): Promise<typeof import("../index.ts").default> {
	freshAgentDir();
	const { default: factory } = await import(`../index.ts?glue-test=${++evaluations}`);
	return factory;
}

const onDisk = (): RegistryFile | undefined => parse(readFileSync(registryFile, "utf8"));
const jobOnDisk = (id: string) => onDisk()?.jobs.find((job) => job.id === id);
const idsOnDisk = () => (onDisk()?.jobs ?? []).map((job) => job.id).join(", ");

/** One message the glue sent, with the options it sent it under. */
interface Sent {
	message: { customType: string; content: unknown; display: boolean; details?: Record<string, unknown> };
	triggerTurn: boolean | undefined;
}

/** What the test needs of a tool the glue registered. */
interface ToolLike {
	execute: (...args: unknown[]) => Promise<{ content: unknown; details: unknown }>;
}

/** A fake `ExtensionAPI` with pi's TUI context: what the glue registers, and everything it sends, sets or notifies. */
interface FakeSession {
	api: ExtensionAPI;
	ctx: ExtensionContext;
	tools: Map<string, ToolLike>;
	handlers: Map<string, ((event: unknown, ctx: unknown) => unknown)[]>;
	messages: Sent[];
	/** Every `ctx.ui.setStatus` call, in order: the key and the text (undefined = cleared). */
	statuses: { key: string; text: string | undefined }[];
	/** Every `ctx.ui.setWidget` call, in order: the key and the lines (undefined = cleared). */
	widgets: { key: string; lines: string[] | undefined }[];
	notifications: { text: string; type: string | undefined }[];
	start(event: SessionStartEvent): Promise<void>;
	shutdown(event?: SessionShutdownEvent): Promise<void>;
	call(tool: string, params?: Record<string, unknown>): Promise<{ text: string; details: Record<string, unknown> }>;
}

/** A fake session with pi's TUI context; `sessionId` is what `ctx.sessionManager.getSessionId()` answers (who owns the jobs started here, NUT-186). */
function fakeSession(sessionId: string): FakeSession {
	const tools = new Map<string, ToolLike>();
	const handlers = new Map<string, ((event: unknown, ctx: unknown) => unknown)[]>();
	const messages: Sent[] = [];
	const statuses: FakeSession["statuses"] = [];
	const widgets: FakeSession["widgets"] = [];
	const notifications: FakeSession["notifications"] = [];
	const ctx = {
		hasUI: true,
		sessionManager: { getSessionId: () => sessionId },
		mode: "tui",
		ui: {
			setStatus(key: string, text: string | undefined) {
				statuses.push({ key, text });
			},
			setWidget(key: string, lines: string[] | undefined) {
				widgets.push({ key, lines });
			},
			notify(text: string, type?: string) {
				notifications.push({ text, type });
			},
			theme: { fg: (tone: string, text: string) => `<${tone}>${text}</>` },
		},
	} as unknown as ExtensionContext;
	const api = {
		registerTool: (tool: { name: string; execute: ToolLike["execute"] }) => {
			tools.set(tool.name, { execute: tool.execute });
		},
		registerCommand: () => {},
		on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
			return () => {};
		},
		sendMessage: (message: Sent["message"], options?: { triggerTurn?: boolean }) => {
			messages.push({ message, triggerTurn: options?.triggerTurn });
		},
	} as unknown as ExtensionAPI;
	const fire = async (event: string, payload: unknown): Promise<void> => {
		for (const handler of handlers.get(event) ?? []) await handler(payload, ctx);
	};
	let calls = 0;
	return {
		api,
		ctx,
		tools,
		handlers,
		messages,
		statuses,
		widgets,
		notifications,
		start: (event) => fire("session_start", event),
		shutdown: (event = { type: "session_shutdown", reason: "new" }) => fire("session_shutdown", event),
		call: async (name, params = {}) => {
			const result = await tools.get(name)!.execute(`call-${++calls}`, params, undefined, undefined, ctx);
			const text = (result.content as { text: string }[]).map((part) => part.text).join("\n");
			return { text, details: result.details as Record<string, unknown> };
		},
	};
}

/** The pgid of a job as the glue reports it (`monitor_list` details) — the only handle the test has on a process the glue started. */
async function pgidOf(session: FakeSession, id: string): Promise<number> {
	const list = await session.call("monitor_list");
	const job = (list.details.jobs as { taskId: string; pgid: number }[]).find((entry) => entry.taskId === id);
	const pgid = job?.pgid ?? 0;
	if (pgid > 0) pgids.push(pgid);
	return pgid;
}

const gone = (pgid: number) => waitFor(() => (groupAlive(pgid) ? undefined : true), `group ${pgid} to be gone`, 6_000);

/**
 * Session A (startup) starts a job and is shut down by `/new`; session B is
 * the new session: the factory runs again on the same module. Returns both,
 * with the glue's registrations of each.
 */
async function newSession(monitorExtension: Awaited<ReturnType<typeof loadGlue>>): Promise<{ a: FakeSession; b: FakeSession; first: string }> {
	const a = fakeSession("sess-a");
	let b: FakeSession | undefined;
	try {
		monitorExtension(a.api);
		await a.start({ type: "session_start", reason: "startup" });
		const first = (await a.call("monitor", { command: "sleep 1", description: "before new", persistent: true })).details.taskId as string;
		assert.equal(jobOnDisk(first)?.state, "running", "session A is live: its job reaches the registry");
		await a.shutdown({ type: "session_shutdown", reason: "new" });
		assert.deepEqual(jobOnDisk(first)?.watch, { status: "ended", reason: "detached" }, "the shutdown detached the watch and killed nothing");

		b = fakeSession("sess-b");
		monitorExtension(b.api); // what pi does on /new: the same module, a new ExtensionAPI
		await b.start({ type: "session_start", reason: "new" });
		return { a, b, first };
	} catch (error) {
		// A failed setup cleans up after itself: the tests' shutdown of their sessions starts only once the sessions exist.
		await a.shutdown();
		await b?.shutdown();
		throw error;
	}
}

test("after /new the new session's runtime is live: a job started there reaches jobs.json (running, then exited with code 0), and its footer line and notices go to that session", { timeout: 20_000 }, async () => {
	const { a, b, first } = await newSession(await loadGlue());
	try {
		const detached = b.messages.filter((sent) => sent.message.customType === "monitor-detached");
		assert.equal(detached.length, 0, "session B is a new session: session A's job is not announced to it (NUT-186 — the notice goes to the session that started the job)");
		assert.match((await b.call("monitor_list")).text, /^- mon-1 \[bash\] before new — running \d+s, watch ended\(detached\) · \[(?:pane|session) \S+\]$/m, "and it is listed all the same, named with its owner (the pane of this very process under herdr, else the session): the registry is one");

		const started = await b.call("monitor", { command: "sleep 1", description: "after new" });
		const id = started.details.taskId as string;
		assert.notEqual(id, first, "a new id, above the registry's");
		assert.equal(jobOnDisk(id)?.state, "running", `the registry lists the job the new session started (${id}) — jobs.json has: ${idsOnDisk()}`);
		await pgidOf(b, id);
		assert.ok(b.statuses.some((status) => status.text?.includes(`${id} after new`)), `the footer line of session B shows it: ${JSON.stringify(b.statuses.at(-1))}`);

		const exitNotice = () => b.messages.find((sent) => sent.message.customType === "monitor-event" && (sent.message.details as { taskId?: string; isFinal?: boolean } | undefined)?.taskId === id && (sent.message.details as { isFinal?: boolean })?.isFinal === true);
		await waitFor(exitNotice, "the exit notice in session B");
		const record = jobOnDisk(id);
		assert.equal(record?.state, "exited", `exited on disk — jobs.json has: ${idsOnDisk()}`);
		assert.deepEqual(record.exit, { code: 0, signal: null });
		assert.equal(exitNotice()!.triggerTurn, true, "the exit notice triggers a turn, in session B");
		await waitFor(() => (b.statuses.at(-1)?.text?.includes(`${id} after new exit 0`) ? true : undefined), "the footer of session B to show the outcome");
		assert.ok(b.statuses.every((status) => status.key === "pi-monitor"), "one status key");
		assert.equal(a.messages.length, 0, "nothing of session B reaches session A: its job printed nothing and its watch ended at the shutdown");
		assert.equal(a.statuses.at(-1)?.text, undefined, "and nothing sets session A's footer again after its shutdown cleared it");
	} finally {
		await b.shutdown();
		await a.shutdown();
	}
});

test("NUT-215: the widget shows a job started here under one key — its line with description, state and the last event line, updated as lines arrive; `ended` once it exits; cleared at the session's shutdown; nothing set with no job", { timeout: 20_000 }, async () => {
	const factory = await loadGlue();
	const s = fakeSession("sess-w");
	try {
		factory(s.api);
		await s.start({ type: "session_start", reason: "startup" });
		assert.equal(s.widgets.length, 0, "no job: no widget call at all (no empty box)");
		const id = (await s.call("monitor", { command: "echo tick-1; sleep 2", description: "clock on builder A", persistent: true })).details.taskId as string;
		await pgidOf(s, id);
		await waitFor(() => s.widgets.some((w) => w.lines?.some((line) => line.endsWith("· tick-1"))), `the widget line carries the last event: ${JSON.stringify(s.widgets.at(-1))}`);
		const lines = s.widgets.at(-1)!.lines!;
		assert.equal(s.widgets.at(-1)!.key, "pi-monitor-widget");
		assert.equal(lines.length, 1);
		assert.match(lines[0], new RegExp(`^● ${id} clock on builder A · running \\d+s · tick-1$`));
		const exit = () => s.messages.find((sent) => sent.message.customType === "monitor-event" && (sent.message.details as { taskId?: string; isFinal?: boolean } | undefined)?.taskId === id && (sent.message.details as { isFinal?: boolean })?.isFinal === true);
		await waitFor(exit, "the exit notice");
		await waitFor(() => s.widgets.at(-1)?.lines?.some((line) => line.includes("ended")), "the widget reads ended");
		assert.match(s.widgets.at(-1)!.lines![0], new RegExp(`^● ${id} clock on builder A · ended exit 0 · ran \\d+s · tick-1$`));
	} finally {
		await s.shutdown({ type: "session_shutdown", reason: "quit" });
	}
	assert.ok(s.widgets.at(-1)?.lines === undefined, "the shutdown clears the widget");
});

test("NUT-215: a job that prints nothing enters the widget at once — `· running Ns` with no last line, from the start's own refresh, not from a line or a tick", { timeout: 20_000 }, async () => {
	const factory = await loadGlue();
	const s = fakeSession("sess-silent");
	try {
		factory(s.api);
		await s.start({ type: "session_start", reason: "startup" });
		const id = (await s.call("monitor", { command: "sleep 4", description: "silent worker", persistent: true })).details.taskId as string;
		await pgidOf(s, id);
		const shown = s.widgets.find((w) => w.lines?.some((line) => line.includes(id)));
		assert.ok(shown, `the widget shows the silent job without waiting for a tick: ${JSON.stringify(s.widgets)}`);
		assert.deepEqual(shown!.lines, [`● ${id} silent worker · running 0s`]);
	} finally {
		await s.shutdown({ type: "session_shutdown", reason: "quit" });
	}
});

test("after /new the TTL timer is armed by the new session: a job started there with a TTL is killed at it and recorded killed(ttl) on disk", { timeout: 20_000 }, async (t) => {
	const { a, b } = await newSession(await loadGlue());
	try {
		// The TTL timer is the runtime's own `setTimeout` (60 s at the least): the mock window holds the `monitor` call and one tick, nothing else runs in between.
		t.mock.timers.enable({ apis: ["setTimeout"] });
		let started: { text: string; details: Record<string, unknown> };
		try {
			started = await b.call("monitor", { command: "sleep 30", description: "ttl after new", persistent: true, ttl_ms: 60_000 });
			t.mock.timers.tick(60_000);
		} finally {
			t.mock.timers.reset();
		}
		const id = started.details.taskId as string;
		assert.match(started.text, /The job itself is killed after 1m 00s \(its TTL, ttl_ms\)\./);
		const record = jobOnDisk(id);
		assert.equal(record?.state, "killed", `killed(ttl) on disk — jobs.json has: ${idsOnDisk()}`);
		assert.equal(record.killReason, "ttl");
		await gone(await pgidOf(b, id));
		const final = b.messages.find((sent) => sent.message.customType === "monitor-event" && (sent.message.details as { taskId?: string; isFinal?: boolean })?.taskId === id && (sent.message.details as { isFinal?: boolean })?.isFinal === true);
		assert.equal((final?.message.details as { reason?: string } | undefined)?.reason, "killed(ttl)", "the watch of session B hears why the job died");
	} finally {
		await b.call("monitor_stop", { taskId: "all" }).catch(() => {}); // a leftover of a red run: by pgid, through the runtime
		await b.shutdown();
		await a.shutdown();
	}
});

test("a job that ended while nobody watched does not stay `running` in the new session's footer until the next /new: the footer's own tick records it (exit unknown, on disk) — no tool call needed", { timeout: 20_000 }, async () => {
	const { a, b, first } = await newSession(await loadGlue()); // A started `sleep 1` and was shut down; B reconciled while it still ran
	try {
		await pgidOf(b, first); // the pgid for the teardown: the one tool call, made while the job is alive
		await waitFor(() => (b.statuses.at(-1)?.text?.includes(`${first} before new exit unknown`) ? true : undefined), "the footer of session B to show the outcome by its own tick", 6_000);
		const record = jobOnDisk(first);
		assert.equal(record?.state, "exited", `recorded by the tick — jobs.json has: ${idsOnDisk()}`);
		assert.deepEqual(record.exit, { code: null, signal: null });
		assert.equal(b.messages.filter((sent) => sent.message.customType === "monitor-event").length, 0, "no watch, no notice: nobody was told, the footer simply stopped lying");
	} finally {
		await b.shutdown();
		await a.shutdown();
	}
});

test("README: /new, /resume and /fork are documented as session switches — the jobs stay and the new session works as on startup", () => {
	const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
	const section = readme.slice(readme.indexOf("## What happens across restarts"), readme.indexOf("## Development"));
	assert.match(section, /`\/new`, `\/resume` and `\/fork` switch sessions — the jobs stay, and the extension starts afresh\./);
	assert.match(section, /new runtime of the extension, exactly as a restart would: its `session_start` reconciles the registry/);
	assert.match(section, /a job you start after the switch is recorded in `jobs\.json` like any other \(running, then `exited` or `killed\(ttl\)`; its TTL timer is armed\)/);
	assert.match(section, /nothing of it is delivered to the new session/);
});

test("NUT-186: a job records the pi session that started it (`ctx.sessionManager.getSessionId()`) as its owner and its herdr pane (`HERDR_PANE_ID`) as a label; a /reload keeps the id and is told about the job; a /new is another owner, told nothing, and its own job records it", { timeout: 20_000 }, async () => {
	const factory = await loadGlue();
	process.env.HERDR_PANE_ID = "w1:p1";
	const a = fakeSession("sess-a");
	let reloaded: FakeSession | undefined;
	let next: FakeSession | undefined;
	try {
		factory(a.api);
		await a.start({ type: "session_start", reason: "startup" });
		const first = (await a.call("monitor", { command: "sleep 30", description: "owned", persistent: true })).details.taskId as string;
		assert.deepEqual(jobOnDisk(first)?.owner, { sessionId: "sess-a", paneId: "w1:p1" }, "the record names its owner: the session (the key) and the pane (a label)");
		await pgidOf(a, first);
		await a.shutdown({ type: "session_shutdown", reason: "reload" });
		assert.deepEqual(onDisk()?.shutdowns, { "sess-a": onDisk()?.lastShutdownAt }, "the shutdown is recorded under the session's id");

		process.env.HERDR_PANE_ID = "w1:p2"; // the same session, after the reload, in another pane: the id is what counts
		reloaded = fakeSession("sess-a");
		factory(reloaded.api);
		await reloaded.start({ type: "session_start", reason: "reload" });
		const detached = reloaded.messages.filter((sent) => sent.message.customType === "monitor-detached");
		assert.equal(detached.length, 1, "the reloaded session keeps its id: it is told about its own job");
		assert.equal(detached[0].triggerTurn, false, "without starting a turn");
		assert.match(String(detached[0].message.content), /\[pi-monitor\] 1 job from an earlier run of this session is still running, unwatched; 0 jobs ended since the last shutdown\./);

		next = fakeSession("sess-b"); // what pi does on /new: the same module, a new ExtensionAPI — and a new session id
		factory(next.api);
		await next.start({ type: "session_start", reason: "new" });
		assert.equal(next.messages.filter((sent) => sent.message.customType === "monitor-detached").length, 0, "a new session is another owner: told nothing");
		const second = (await next.call("monitor", { command: "sleep 30", description: "after new", persistent: true })).details.taskId as string;
		assert.deepEqual(jobOnDisk(second)?.owner, { sessionId: "sess-b", paneId: "w1:p2" }, "and its own job records it");
		assert.match((await next.call("monitor_list")).text, /^- mon-1 \[bash\] owned — running \d+s, watch ended\(detached\) · \[pane w1:p1\]$/m, "the listing of the new session names the owner of the old session's job");
		await pgidOf(next, second);
	} finally {
		await next?.shutdown();
		await reloaded?.shutdown();
		await a.shutdown();
	}
});

test("glue source: the owner is the session id ctx.sessionManager gives at session_start, with HERDR_PANE_ID as its pane label", () => {
	const glue = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
	assert.match(glue, /pi\.on\("session_start", async \(_event, ctx\) => \{[\s\S]*?ctx\.sessionManager\.getSessionId\(\)/, "read at every session_start (a /new runs the factory again; /reload fires it again on the same id)");
	assert.match(glue, /process\.env\.HERDR_PANE_ID/, "the pane: a label, from herdr's own variable");
});

test("glue source: no module-scope `pi` — each factory call builds its runtime with a deliver that closes over its own session's `pi`", () => {
	// A module-scope `pi` that the factory reassigns lets a runtime deliver into whichever session ran the factory last;
	// a shut-down runtime delivers nothing, so only the source can pin that the old one never *could* reach the new session.
	const glue = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
	assert.doesNotMatch(glue, /^let pi\b/m, "no module-scope `let pi` for the factory to reassign");
	assert.doesNotMatch(glue, /^const pi\b/m, "no module-scope `const pi`");
	assert.match(glue, /export default function monitorExtension\(pi: ExtensionAPI\) \{[\s\S]*?new MonitorRuntime\(\{\s*deliver: \(notice\) => notify\(pi, notice\)/, "the runtime's deliver closes over the factory's own parameter");
});

test("#16: monitor with an invalid notifyOn answers an error result (isError: true, one line quoting the pattern and the regex error, nothing started) — the execute does not reject", { timeout: 20_000 }, async () => {
	const factory = await loadGlue();
	const session = fakeSession("sess-x");
	factory(session.api);
	await session.start({ type: "session_start", reason: "startup" });
	try {
		for (const pattern of ["[", "/(/", "/tick/g"]) {
			const result = (await session.tools.get("monitor")!.execute(`call-${pattern}`, { command: "sleep 30", description: "d", notifyOn: pattern }, undefined, undefined, session.ctx)) as { content: { text: string }[]; details: Record<string, unknown>; isError?: boolean };
			assert.equal(result.isError, true, `notifyOn ${JSON.stringify(pattern)}: pi flags the result as an error`);
			assert.equal(result.content.length, 1);
			const text = result.content[0].text;
			assert.ok(!text.includes("\n") && text.includes(JSON.stringify(pattern)), `one line quoting the pattern: ${text}`);
			assert.match(text, /Invalid regular expression|flags i, m, s/, text);
			assert.equal(result.details.taskId, undefined);
		}
		const list = await session.call("monitor_list");
		assert.deepEqual(list.details.jobs, [], "no job was started");
	} finally {
		await session.shutdown();
	}
});
