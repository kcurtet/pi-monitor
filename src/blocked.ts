/**
 * The blocked protocol, pure (no pi, no Node I/O): the marker line a wrapper
 * prints when it needs a human decision, and the **job** flag it raises.
 *
 * A line matching `^::monitor-blocked::\s*(.*)$` on stdout or stderr marks the
 * job blocked with the captured question. Any later line (either log, a marker
 * included) lowers the flag, so a later marker raises it again — that is the
 * "once per silent period" rule: one raise per stretch of silence after a
 * marker. The job keeps running throughout; nothing here touches processes.
 */

/** The blocked flag of a job: the question while blocked, down otherwise. */
export interface BlockedFlag {
	blocked: boolean;
	/** The marker's question while blocked; undefined otherwise. */
	question: string | undefined;
}

/** A flag at rest (every new job record starts here). */
export function notBlocked(): BlockedFlag {
	return { blocked: false, question: undefined };
}

/** The question as the texts show it: a bare marker has none. */
export function questionText(question: string | undefined): string {
	return question || "(no question)";
}

/** The marker, anchored to the whole line; the capture is the question. */
export const BLOCKED_MARKER = /^::monitor-blocked::\s*(.*)$/;

/**
 * The question when `line` is a marker (the raw line of either log — the
 * `[stderr] ` tag of the notices is applied after detection), else undefined.
 * A bare marker is a marker with an empty question.
 */
export function markerQuestion(line: string): string | undefined {
	const match = BLOCKED_MARKER.exec(line);
	return match ? match[1].trim() : undefined;
}

/**
 * Feeds one output line of the job to its flag. Returns the question when
 * this line raises the flag — every marker does, whatever the flag was — and
 * undefined for any other line. The caller turns a raise into a `blocked`
 * notice when a watch is attached; the flag itself is the job's, always.
 */
export function feedLine(flag: BlockedFlag, line: string): string | undefined {
	flag.blocked = false;
	flag.question = undefined;
	const question = markerQuestion(line);
	if (question === undefined) return undefined;
	flag.blocked = true;
	flag.question = question;
	return question;
}
