import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import test, { after } from "node:test";

import { renderNotice } from "../src/notice.ts";
import { MonitorRuntime } from "../src/runtime.ts";
import type { Notice } from "../src/watch-core.ts";

/**
 * WebSocket watches take the quiet policy (ticket #7): a minimal ws server
 * (handshake + unmasked text/close frames — enough for Node's WebSocket
 * client) feeds a real watch through the Node-only runtime.
 */
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor<T>(probe: () => T | undefined | false, what: string, timeoutMs = 5_000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = probe();
		if (value !== undefined && value !== false) return value;
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await sleep(20);
	}
}

interface WsServer {
	url: string;
	/** Resolves once a client completed the handshake. */
	connected: Promise<void>;
	send(text: string): void;
	/** A close frame, then the socket is destroyed (a close without a frame also ends the client). */
	close(): void;
}

const servers: WsServer[] = [];
after(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	for (const server of servers) server.close();
});

async function wsServer(): Promise<WsServer> {
	let socket: Duplex | undefined;
	let resolveConnected: () => void = () => {};
	const connected = new Promise<void>((resolve, reject) => {
		resolveConnected = resolve;
		setTimeout(() => reject(new Error("no WebSocket handshake within 3 s")), 3_000).unref?.();
	});
	const server = createServer();
	server.on("upgrade", (req, sock) => {
		const key = req.headers["sec-websocket-key"] ?? "";
		const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
		sock.write(["HTTP/1.1 101 Switching Protocols", "Upgrade: websocket", "Connection: Upgrade", `Sec-WebSocket-Accept: ${accept}`, "", ""].join("\r\n"));
		sock.on("error", () => {});
		sock.on("data", () => {}); // the client's masked frames are not read here
		socket = sock;
		resolveConnected();
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/`;
	const frame = (opcode: number, payload = Buffer.alloc(0)): Buffer => {
		const header = payload.length < 126 ? Buffer.from([opcode, payload.length]) : Buffer.from([opcode, 126, payload.length >> 8, payload.length & 0xff]);
		return Buffer.concat([header, payload]);
	};
	const ws: WsServer = {
		url,
		connected,
		send: (text) => socket!.write(frame(0x81, Buffer.from(text))),
		close: () => {
			socket?.write(frame(0x88));
			setTimeout(() => {
				socket?.destroy();
				server.close();
			}, 50);
		},
	};
	servers.push(ws);
	return ws;
}

/** A temp registry/log directory per harness: the runtime must never read or write the real `~/.pi/agent/pi-monitor` from a test. */
const dirs: string[] = [];

function harness() {
	const notices: Notice[] = [];
	const dir = mkdtempSync(join(tmpdir(), "pi-monitor-ws-"));
	dirs.push(dir);
	const rt = new MonitorRuntime({ deliver: (notice) => notices.push(notice), flushMs: 100, maxWaitMs: 500, logDirectory: dir });
	const events = () => notices.filter((n) => !n.isFinal && n.reason === undefined);
	const finals = () => notices.filter((n) => n.isFinal);
	return { rt, notices, events, finals };
}

test("AC (g) quiet: a ws watch with untilExit — messages arrive, no events notice; on close exactly one exit notice (socket closed)", { timeout: 15_000 }, async () => {
	const server = await wsServer();
	const h = harness();
	const started = h.rt.start({ ws: server.url, description: "feed", untilExit: true, persistent: true });
	const id = started.details.taskId;
	assert.equal(started.details.untilExit, true);
	assert.match(started.text, /not on each event \(untilExit\)/);
	await server.connected;
	server.send("alpha");
	server.send("beta");
	await sleep(400); // longer than the debounce (100 ms) and the max-wait (500 ms) is not due yet
	assert.deepEqual(h.events(), [], `no events notice under untilExit: ${JSON.stringify(h.notices.map((n) => n.reason))}`);
	assert.equal(h.rt.watches.size, 1, "the watch goes on");
	const core = h.rt.watches.get(id)!.core;
	assert.equal(core.pendingCount, 0, "nothing buffered under untilExit");
	assert.deepEqual(core.stats, { eventCount: 2, dropped: 0 }, "counted, none dropped");
	server.close();
	const final = await waitFor(() => h.finals()[0], "the exit notice on close");
	assert.equal(final.reason, "socket closed");
	assert.deepEqual(final.lines, ["alpha", "beta"], "the exit notice carries the tail");
	assert.equal(h.notices.length, 1, "exactly one notice: the exit (no events notice before it)");
	assert.equal(h.rt.watches.size, 0, "the watch is forgotten");
});

test("a ws watch has no job: no footer entry, no attach, and /monitors <id> says so", { timeout: 15_000 }, async () => {
	const server = await wsServer();
	const h = harness();
	const { taskId } = h.rt.start({ ws: server.url, description: "feed", persistent: true }).details;
	await server.connected;
	assert.equal(h.rt.jobs.size, 0, "no job behind a ws watch");
	assert.deepEqual(h.rt.footerJobs(), { jobs: [], elsewhere: 0 }, "no footer entry");
	assert.equal(h.rt.attach({ taskId }).details.attached, false, "no attach");
	assert.match(h.rt.attach({ taskId }).text, /^No job with taskId/);
	assert.match(h.rt.detail(taskId).text, /is a WebSocket watch: it has no job and no log/);
	h.rt.stop({ taskId });
	server.close();
});

test("a ws watch takes notifyOn (only matching frames are events) and the debounce; stallMs has nothing to detect on (no job) and times out at most in 24 h", { timeout: 15_000 }, async () => {
	const server = await wsServer();
	const h = harness();
	const started = h.rt.start({ ws: server.url, description: "feed", notifyOn: "^keep", stallMs: 400, timeout_ms: 999_999_999 });
	assert.equal(started.details.timeoutMs, 86_400_000, "the ws deadline is capped at 24 h = 86 400 000 ms (no job behind it)");
	assert.doesNotMatch(started.text, /stalled/, `stallMs is ignored on a ws watch: the start text must not promise a stalled notice: ${started.text}`);
	assert.equal("stallMs" in started.details, false, "and the details do not report a stallMs the watch will never honour");
	await server.connected;
	server.send("drop me");
	server.send("keep this");
	const notice = await waitFor(() => h.events()[0], "the events notice");
	await sleep(700); // past the debounce (100 ms) and well past stallMs (400 ms): an honoured stallMs would have fired by now
	assert.deepEqual(h.events().flatMap((n) => n.lines), ["keep this"], "only the matching frame became an event");
	assert.equal(h.notices.filter((n) => n.reason === "stalled").length, 0, "no stalled notice for a ws watch: there is no job to be silent");
	assert.ok(!renderNotice(notice.watch, notice.lines, notice.isFinal, notice.reason).includes("Full output:"), "a ws watch has no log files to name");
	h.rt.stop({ taskId: started.details.taskId });
	assert.equal(h.rt.watches.size, 0);
	server.close();
});

test("#24 AC (f): a ws watch that received 20 frames before it closes → the final notice carries frames 6–20, the tail, like a bash watch", { timeout: 15_000 }, async () => {
	const server = await wsServer();
	const h = harness();
	h.rt.start({ ws: server.url, description: "feed", untilExit: true, persistent: true });
	await server.connected;
	for (let i = 1; i <= 20; i++) server.send(`frame ${i}`);
	await sleep(300); // the frames reached the watch (under untilExit nothing goes out: the debounce is 100 ms)
	assert.deepEqual(h.events(), []);
	server.close();
	const final = await waitFor(() => h.finals()[0], "the final notice on close");
	assert.equal(final.reason, "socket closed");
	assert.deepEqual(final.lines, Array.from({ length: 15 }, (_, i) => `frame ${i + 6}`), "frame 6 … frame 20: delivered or not, here never delivered");
	assert.equal(h.notices.length, 1, "exactly one notice: the final one");
});
