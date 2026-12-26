import assert from "node:assert/strict";
import { homedir } from "node:os";
import test from "node:test";

import { abbreviateHome, cwdSuffix } from "../src/paths.ts";

/** The cwd suffix of the listings and results: ` · [dir]` for a job of another directory, `$HOME` abbreviated to `~`. */

const HOME = homedir();
const A = `${HOME}/dev/a`;
const B = `${HOME}/dev/b`;

test("AC (e) helper: ` · [dir]` for a job of another directory with $HOME abbreviated to `~`; nothing for the session's own directory (compared as recorded), a missing cwd or no session cwd", () => {
	assert.equal(cwdSuffix(B, A), " · [~/dev/b]");
	assert.equal(cwdSuffix("/srv/app", A), " · [/srv/app]", "outside the home directory: the path as recorded");
	assert.equal(cwdSuffix(A, A), "", "the session's own directory: no suffix");
	assert.equal(cwdSuffix(`${A}/`, A), " · [~/dev/a/]", "no normalisation: a trailing slash is another spelling, hence elsewhere");
	assert.equal(cwdSuffix(`${HOME}/dev/link-to-a`, A), " · [~/dev/link-to-a]", "a symlink to the session's directory is elsewhere too");
	assert.equal(cwdSuffix(undefined, A), "", "a record without cwd");
	assert.equal(cwdSuffix(B, undefined), "", "no session cwd given: nothing to compare with");
	assert.equal(cwdSuffix(B, A, " "), " [~/dev/b]", "the separator is the caller's: an id list writes `mon-2 [~/dev/b]`");
	assert.equal(abbreviateHome(B, "/home/kx"), "~/dev/b");
	assert.equal(abbreviateHome("/home/kx", "/home/kx"), "~");
	assert.equal(abbreviateHome("/home/kx2/x", "/home/kx"), "/home/kx2/x", "only the whole home directory is abbreviated, not a sibling that shares its prefix");
	assert.equal(abbreviateHome("/srv/app", "/home/kx"), "/srv/app");
	assert.equal(abbreviateHome(B), "~/dev/b", "the home directory defaults to the process's");
});
