/**
 * Watch policy constants. The notification and tool-description text is built
 * from these values, so changing one changes user-visible wording.
 */

export const DEFAULT_TIMEOUT_MS = 10 * 60_000; // 10 min
export const MAX_TIMEOUT_MS = 60 * 60_000; // 1 h
export const FLUSH_INTERVAL_MS = 2_000; // batch events, notify at most every 2s
export const MAX_EVENTS_PER_NOTICE = 15;
export const MAX_LINE_LENGTH = 500;
export const MAX_PENDING = 200; // drop-oldest cap on buffered lines
