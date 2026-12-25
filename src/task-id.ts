/** Mints watch ids: `mon-N`, in start order. Ids are never reused within a runtime. */
export function createTaskIdAssigner(): () => string {
	let nextId = 1;
	return () => `mon-${nextId++}`;
}
