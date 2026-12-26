/**
 * The registry file on disk (Node only, no pi): read `jobs.json` beside the
 * logs, write it atomically (a temp file in the same directory, then
 * rename), keep a damaged file aside, delete a pruned job's logs. The data
 * side — parsing, merging, serialising — is the pure `./registry-file.ts`.
 * Every operation is best effort: the registry is never allowed to crash the
 * session (spec edge case). A failure to write is reported on stderr once
 * per store (reset by a successful write) and as `false` to the caller.
 */

import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { JobRecord } from "./jobs.ts";
import { parse, REGISTRY_FILE_NAME, serialise, type RegistryFile } from "./registry-file.ts";

export const CORRUPT_SUFFIX = ".corrupt";

/** `<log dir>/jobs.json` — the registry lives beside the logs it names. */
export function registryPath(logDirectory: string): string {
	return join(logDirectory, REGISTRY_FILE_NAME);
}

export interface RegistryStore {
	/** The parsed registry, or undefined when there is none or it is corrupt (a corrupt file is kept aside as `jobs.json.corrupt`). */
	load(): RegistryFile | undefined;
	/** Atomically replaces the file; false when it could not be written (a missing directory is created; the failure is reported on stderr once until a write succeeds). */
	save(file: RegistryFile): boolean;
	/** Deletes a job's two log files (pruning). */
	removeLogs(job: JobRecord): void;
}

export function createRegistryStore(logDirectory: string): RegistryStore {
	const path = registryPath(logDirectory);
	// A failed write is reported once per store (so a read-only directory does not flood the session's stderr);
	// a write that succeeds resets it, so a later failure is heard again.
	let reported = false;
	return {
		load() {
			let text: string;
			try {
				text = readFileSync(path, "utf8");
			} catch {
				return undefined; // missing or unreadable: an empty registry
			}
			const file = parse(text);
			if (file === undefined) {
				try {
					renameSync(path, `${path}${CORRUPT_SUFFIX}`);
				} catch {
					// could not be moved aside: the next save replaces it
				}
			}
			return file;
		},
		save(file) {
			try {
				mkdirSync(dirname(path), { recursive: true });
				const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
				writeFileSync(temp, serialise(file), "utf8");
				renameSync(temp, path);
				reported = false;
				return true;
			} catch (err) {
				if (!reported) {
					reported = true;
					console.error(`pi-monitor: could not write the registry ${path} (${err instanceof Error ? err.message : String(err)}); jobs keep running, later writes retry.`);
				}
				return false;
			}
		},
		removeLogs(job) {
			for (const log of [job.logs.stdout, job.logs.stderr]) {
				try {
					if (statSync(log).isFile()) rmSync(log);
				} catch {
					// already gone
				}
			}
		},
	};
}
