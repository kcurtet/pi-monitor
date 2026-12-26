import assert from "node:assert/strict";
import test from "node:test";

import {
	DEFAULT_TIMEOUT_MS,
	FLUSH_INTERVAL_MS,
	MAX_EVENTS_PER_NOTICE,
	MAX_LINE_LENGTH,
	MAX_PENDING,
	MAX_TIMEOUT_MS,
} from "../src/policy.ts";

test("policy constants: v0.1 values (they are baked into the tool description and notices) except the maximum deadline, 24 h since ticket #4", () => {
	assert.equal(DEFAULT_TIMEOUT_MS, 600_000);
	assert.equal(MAX_TIMEOUT_MS, 86_400_000);
	assert.equal(FLUSH_INTERVAL_MS, 2_000);
	assert.equal(MAX_EVENTS_PER_NOTICE, 15);
	assert.equal(MAX_LINE_LENGTH, 500);
	assert.equal(MAX_PENDING, 200);
});
