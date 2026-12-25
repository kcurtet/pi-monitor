import assert from "node:assert/strict";
import test from "node:test";

import { createTaskIdAssigner } from "../src/task-id.ts";

test("task ids are mon-N, assigned in call order without gaps", () => {
	const nextId = createTaskIdAssigner();
	assert.equal(nextId(), "mon-1");
	assert.equal(nextId(), "mon-2");
	assert.equal(nextId(), "mon-3");
});

test("each assigner counts on its own", () => {
	const a = createTaskIdAssigner();
	const b = createTaskIdAssigner();
	a();
	a();
	assert.equal(b(), "mon-1");
	assert.equal(a(), "mon-3");
});
