/**
 * Test-only module resolution (Node only, no pi): lets `node --test` import
 * `../index.ts`. The glue's bare `typebox` import is resolved by pi itself
 * when pi loads the extension (the module runs from inside pi's install);
 * a plain `node` run from this checkout finds no `node_modules` and fails
 * with `ERR_MODULE_NOT_FOUND`. This file is the hooks module of a
 * `module.register()` call — made by `test/new-session.test.ts` before it
 * imports the glue: a `resolve` hook that hands the bare package names
 * `tsconfig.check.json` maps (the one place pi's install is recorded) to
 * Node's own default resolution, started from pi's package directory
 * (`parentURL` is what the default resolver walks up from, so the lookup
 * finds pi's `node_modules` exactly as pi's own code does, exports
 * conditions included). Nothing is installed and nothing changes for pi:
 * the hook lives in the test process only; every other specifier is
 * resolved untouched.
 */

import { readFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { pathToFileURL } from "node:url";

interface ResolveContext {
	parentURL?: string | undefined;
	conditions?: string[] | undefined;
	importAttributes?: object | undefined;
}

interface ResolveResult {
	url: string;
	format?: string | null;
	shortCircuit?: boolean;
	importAttributes?: object;
}

/** The package a specifier names (`typebox`, `@scope/pkg` — a subpath belongs to its package), or undefined when it is not a bare specifier. */
function packageName(specifier: string): string | undefined {
	if (specifier.startsWith(".") || specifier.startsWith("/") || /^[a-z][a-z\d+.-]*:/i.test(specifier)) return undefined; // relative, absolute, a URL (`node:fs`, `file:`) or a `data:` URL
	if (specifier.startsWith("@")) {
		const slash = specifier.indexOf("/", specifier.indexOf("/") + 1); // the second slash: the first one separates the scope
		return slash === -1 ? specifier : specifier.slice(0, slash);
	}
	const slash = specifier.indexOf("/");
	return slash === -1 ? specifier : specifier.slice(0, slash);
}

/** Where `tsconfig.check.json` maps pi's packages: the directory of the `@earendil-works/pi-coding-agent` entry (`<node_modules>/@earendil-works/pi-coding-agent/dist/index.d.ts` → its package directory) and the bare names mapped. */
function piInstall(): { packageDir: string; names: Set<string> } {
	const config = JSON.parse(readFileSync(new URL("../tsconfig.check.json", import.meta.url), "utf8")) as { compilerOptions: { paths: Record<string, string[]> } };
	const entries = Object.entries(config.compilerOptions.paths);
	const names = new Set(entries.map(([name]) => packageName(name)).filter((name): name is string => name !== undefined));
	const pi = entries.find(([name]) => packageName(name) === "@earendil-works/pi-coding-agent")?.[1][0];
	if (!pi || !pi.split(sep).includes("node_modules")) throw new Error(`tsconfig.check.json does not map @earendil-works/pi-coding-agent into a node_modules install (${pi ?? "no entry"})`);
	return { packageDir: dirname(dirname(pi)), names };
}

const { packageDir, names } = piInstall();
const parentURL = pathToFileURL(join(packageDir, "package.json")).href;

export async function resolve(specifier: string, context: ResolveContext, nextResolve: (specifier: string, context: ResolveContext) => Promise<ResolveResult>): Promise<ResolveResult> {
	const name = packageName(specifier);
	return name !== undefined && names.has(name) ? nextResolve(specifier, { ...context, parentURL }) : nextResolve(specifier, context);
}
