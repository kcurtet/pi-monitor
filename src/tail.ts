/**
 * Tail a file that another process appends to (Node only, no pi). Polling:
 * every `poll()` stats the path and reads what is new since the last poll.
 *
 * - The first time the file is seen, reading starts at `startAt` (the size the
 *   file had when the job was spawned), at 0 if the path did not exist until
 *   then, or at its current end — content that was there before the job is
 *   never replayed.
 * - If the file disappears, is replaced (new inode) or shrinks, the tailer
 *   restarts from 0 of whatever appears next (spec edge case "Log file deleted
 *   externally → tail restarts from 0 when it reappears"). A trailing partial
 *   line of the old file is emitted before the restart so it is not lost.
 * - Only complete lines are emitted; the trailing partial is returned by
 *   `flushPartial()` when the job has ended.
 */

import { closeSync, openSync, readSync, statSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";

export const DEFAULT_POLL_MS = 250;
/** Read at most this much per poll so a fire-hose writer cannot stall the session. */
const MAX_BYTES_PER_POLL = 1024 * 1024;

export interface FileTailerOptions {
	/** Byte offset to start from the first time the file is seen (default: its size then). */
	startAt?: number;
}

/** At most this many bytes are read from the end of a file to answer "its last lines" (a huge log must not stall the session). */
export const MAX_TAIL_BYTES = 64 * 1024;

/**
 * The last `MAX_TAIL_BYTES` of a file as text, for `lastLines()` (pure). When
 * the read starts past byte 0 the first, necessarily partial, line is dropped.
 * A missing or unreadable file is an empty string — never an exception.
 */
export function readLastLines(path: string, maxBytes = MAX_TAIL_BYTES): string {
	let size: number;
	try {
		size = statSync(path).size;
	} catch {
		return "";
	}
	const start = Math.max(0, size - maxBytes);
	const buffer = Buffer.alloc(size - start);
	let read = 0;
	try {
		const fd = openSync(path, "r");
		try {
			read = readSync(fd, buffer, 0, buffer.length, start);
		} finally {
			closeSync(fd);
		}
	} catch {
		return "";
	}
	const text = buffer.subarray(0, read).toString("utf8");
	if (start === 0) return text;
	const newline = text.indexOf("\n");
	return newline < 0 ? "" : text.slice(newline + 1);
}

export class FileTailer {
	readonly path: string;
	private readonly onLine: (line: string) => void;
	private readonly options: FileTailerOptions;
	private offset = 0;
	private inode: number | undefined;
	/** A file has been seen at least once (so a later appearance is a reappearance). */
	private known = false;
	/** The path did not exist before the first sighting: its content is all new. */
	private missing = false;
	private carry = "";
	private readonly decoder = new StringDecoder("utf8");
	private timer?: ReturnType<typeof setInterval>;

	constructor(path: string, onLine: (line: string) => void, options: FileTailerOptions = {}) {
		this.path = path;
		this.onLine = onLine;
		this.options = options;
	}

	start(pollMs = DEFAULT_POLL_MS): void {
		if (this.timer) return;
		this.poll();
		this.timer = setInterval(() => this.poll(), pollMs);
		this.timer.unref?.();
	}

	/** Stops polling; `poll()` and `flushPartial()` stay usable. */
	stop(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
	}

	/** Reads everything new and emits the complete lines found. */
	poll(): void {
		let size: number;
		let ino: number;
		try {
			const st = statSync(this.path);
			if (!st.isFile()) {
				this.restart();
				return;
			}
			size = st.size;
			ino = st.ino;
		} catch {
			this.restart();
			return;
		}
		if (this.known && (this.inode !== ino || size < this.offset)) this.restart();
		if (!this.known) {
			this.offset = this.options.startAt ?? (this.missing ? 0 : size);
		}
		this.known = true;
		this.inode = ino;
		if (size <= this.offset) return;

		const length = Math.min(size - this.offset, MAX_BYTES_PER_POLL);
		const buffer = Buffer.alloc(length);
		let read: number;
		try {
			const fd = openSync(this.path, "r");
			try {
				read = readSync(fd, buffer, 0, length, this.offset);
			} finally {
				closeSync(fd);
			}
		} catch {
			// Gone (or unreadable) between stat and read: treat as lost, never throw from a poll.
			this.restart();
			return;
		}
		this.offset += read;
		this.emit(this.decoder.write(buffer.subarray(0, read)));
	}

	/** The trailing line without its newline, if any; only meaningful once the writer is done. */
	flushPartial(): string | undefined {
		const text = this.carry + this.decoder.end();
		this.carry = "";
		const line = stripCarriageReturn(text);
		return line.trim() ? line : undefined;
	}

	private emit(text: string): void {
		this.carry += text;
		let idx: number;
		while ((idx = this.carry.indexOf("\n")) >= 0) {
			const line = stripCarriageReturn(this.carry.slice(0, idx));
			this.carry = this.carry.slice(idx + 1);
			this.onLine(line);
		}
	}

	private restart(): void {
		if (!this.known) {
			this.missing = true; // never seen: when it appears it is read from `startAt` / 0
			return;
		}
		const partial = this.flushPartial();
		if (partial !== undefined) this.onLine(partial);
		this.offset = 0;
		this.inode = undefined;
	}
}

function stripCarriageReturn(line: string): string {
	return line.endsWith("\r") ? line.slice(0, -1) : line;
}
