/**
 * Where job output lives: `<agent dir>/pi-monitor/<id>.stdout.log` and
 * `<id>.stderr.log`, with the agent dir taken from `PI_CODING_AGENT_DIR`
 * (pi's own variable) or `~/.pi/agent`. Pure path arithmetic plus `os.homedir()`.
 */

import { homedir } from "node:os";
import { join } from "node:path";

export const LOG_DIR_NAME = "pi-monitor";

/** The two log files of one job/watch, appended to by the job's stdout and stderr. */
export interface LogPaths {
	stdout: string;
	stderr: string;
}

export function agentDir(env: NodeJS.ProcessEnv = process.env): string {
	return env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

export function logDirectory(env: NodeJS.ProcessEnv = process.env): string {
	return join(agentDir(env), LOG_DIR_NAME);
}

/** `logPaths(dir, "mon-1")` → `dir/mon-1.stdout.log`, `dir/mon-1.stderr.log`. */
export function logPaths(dir: string, id: string): LogPaths {
	return { stdout: join(dir, `${id}.stdout.log`), stderr: join(dir, `${id}.stderr.log`) };
}

/**
 * A directory as the listings write it: `~/dev/b` when it is the home
 * directory or lies under it (the whole home directory — a sibling that
 * merely shares its prefix is not), the path as recorded otherwise.
 */
export function abbreviateHome(dir: string, home: string = homedir()): string {
	if (dir === home) return "~";
	return dir.startsWith(home + "/") ? "~" + dir.slice(home.length) : dir;
}

/**
 * The suffix that names a job's directory when it is not the session's:
 * ` · [~/dev/b]` — `separator` is the caller's (an id list writes
 * `mon-2 [~/dev/b]`). Nothing when both directories are the same string (the
 * recorded spellings are compared as they are: no normalisation, so a symlinked
 * or differently spelled directory is "elsewhere"), when the record carries no
 * `cwd`, or when no session directory is given (then there is nothing to
 * compare with, and the lines stay as short as today's).
 */
export function cwdSuffix(jobCwd: string | undefined, sessionCwd: string | undefined, separator = " · "): string {
	if (!jobCwd || !sessionCwd || jobCwd === sessionCwd) return "";
	return `${separator}[${abbreviateHome(jobCwd)}]`;
}
