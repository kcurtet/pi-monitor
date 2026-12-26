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
