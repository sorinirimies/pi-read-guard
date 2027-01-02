import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import readGuard, {
	countLinesCapped,
	matchesIgnore,
	pathSpellings,
	possibleTargets,
	resolveReadTarget,
	resolveToolPath,
} from "../extensions/read-guard.ts";

const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n");

describe("resolveToolPath", () => {
	// Expectations go through path.resolve / join so they hold on Windows too.
	const cwd = "/work/proj";
	const home = "/home/u";
	const norm = (s: string) => s.replace(/\\/g, "/");
	const r = (...p: string[]) => resolve(...p);

	it("resolves relative and absolute paths", () => {
		expect(resolveToolPath("a/b.ts", cwd, home, "linux")).toBe(r(cwd, "a/b.ts"));
		expect(resolveToolPath("/abs/x.ts", cwd, home, "linux")).toBe(r("/abs/x.ts"));
		expect(resolveToolPath("../up.ts", cwd, home, "linux")).toBe(r(cwd, "../up.ts"));
	});

	it("strips a leading @ (pi's file-mention syntax)", () => {
		expect(resolveToolPath("@src/a.ts", cwd, home, "linux")).toBe(r(cwd, "src/a.ts"));
		expect(resolveToolPath("@/abs/a.ts", cwd, home, "linux")).toBe(r("/abs/a.ts"));
	});

	it("expands ~ and ~/", () => {
		expect(resolveToolPath("~", cwd, home, "linux")).toBe(r(home));
		expect(resolveToolPath("~/notes/x.md", cwd, home, "linux")).toBe(r(join(home, "notes/x.md")));
		expect(resolveToolPath("@~/x", cwd, home, "linux")).toBe(r(join(home, "x")));
		expect(resolveToolPath("~user/x", cwd, home, "linux")).toBe(r(cwd, "~user/x")); // not expanded, like pi
	});

	it("turns file:// URLs into paths, and leaves malformed ones alone", () => {
		const url = pathToFileURL(r("/tmp/x.ts")).href; // valid on every OS (Windows needs a drive letter)
		expect(resolveToolPath(url, cwd, home, "linux")).toBe(r("/tmp/x.ts"));
		expect(() => resolveToolPath("file://%zz", cwd, home, "linux")).not.toThrow();
	});

	it("normalises Unicode spaces to a plain space", () => {
		expect(resolveToolPath("a\u00A0b\u202Fc\u3000d.ts", cwd, home, "linux")).toBe(r(cwd, "a b c d.ts"));
	});

	it("strips a bare @ exactly like pi < 1.11 did (it meant the cwd)", () => {
		// Regression: the old resolveToolPath stripped `@` even when it was the whole input, so `@` meant
		// the cwd. The exported wrapper and the legacy candidate must keep that, or a plugin that guards a
		// bare `@` would look at `<cwd>/@` instead of the directory pi reads.
		expect(resolveToolPath("@", cwd, home, "linux")).toBe(r(cwd));
		expect(possibleTargets("@", cwd, home, "linux").map((t) => t.path)).toContain(r(cwd));
		expect(pathSpellings("@")).toEqual(["@", ""]);
	});

	it("handles Windows shell paths and ~\\ on win32 only", () => {
		expect(norm(resolveToolPath("/c/Users/me/x.ts", cwd, home, "win32"))).toContain("C:/Users/me/x.ts");
		expect(norm(resolveToolPath("/mnt/d/proj/x.ts", cwd, home, "win32"))).toContain("D:/proj/x.ts");
		expect(norm(resolveToolPath("/cygdrive/e/x", cwd, home, "win32"))).toContain("E:/x");
		expect(norm(resolveToolPath("/c", cwd, home, "win32"))).toContain("C:");
		expect(norm(resolveToolPath("//server/share/x", cwd, home, "win32"))).toMatch(/server\/share\/x/);
		expect(norm(resolveToolPath("/usr/bin\\x", cwd, home, "win32"))).toContain("/usr/bin/x"); // has a backslash: left alone
		expect(norm(resolveToolPath("/etc/hosts", cwd, home, "win32"))).toContain("/etc/hosts"); // not a drive path
		expect(norm(resolveToolPath("~\\x", cwd, home, "win32"))).toContain("home/u/x");
		expect(resolveToolPath("/c/Users/me/x.ts", cwd, home, "linux")).toBe(r("/c/Users/me/x.ts"));
	});
});

describe("possibleTargets: the path maths every spelling goes through", () => {
	// Expectations go through path.resolve / join so they hold on Windows too.
	const cwd = "/work/proj";
	const home = "/home/u";
	const norm = (s: string) => s.replace(/\\/g, "/");
	const r = (...p: string[]) => resolve(...p);
	/** The candidates for one input, on one platform. */
	const targets = (input: string, platform = "linux") =>
		possibleTargets(input, cwd, home, platform).map((t) => t.path);
	/** The reading as written is always first. */
	const literal = (input: string, platform = "linux") => targets(input, platform)[0];

	it("resolves relative and absolute paths", () => {
		expect(literal("a/b.ts")).toBe(r(cwd, "a/b.ts"));
		expect(literal("/abs/x.ts")).toBe(r("/abs/x.ts"));
		expect(literal("../up.ts")).toBe(r(cwd, "../up.ts"));
	});

	it("keeps a leading @ (pi >= 1.11) and adds the stripped reading (pi < 1.11)", () => {
		expect(literal("@src/a.ts")).toBe(r(cwd, "@src/a.ts"));
		expect(targets("@src/a.ts")).toContain(r(cwd, "src/a.ts"));
		expect(targets("@/abs/a.ts")).toContain(r("/abs/a.ts"));
	});

	it("expands ~ and ~/", () => {
		expect(literal("~")).toBe(r(home));
		expect(literal("~/notes/x.md")).toBe(r(join(home, "notes/x.md")));
		expect(targets("@~/x")).toContain(r(join(home, "x")));
		expect(targets("~user/x")).toEqual([r(cwd, "~user/x")]); // not expanded, like pi
	});

	it("turns file:// URLs into paths, and leaves malformed ones alone", () => {
		const url = pathToFileURL(r("/tmp/x.ts")).href; // valid on every OS (Windows needs a drive letter)
		expect(literal(url)).toBe(r("/tmp/x.ts"));
		expect(() => targets("file://%zz")).not.toThrow();
	});

	it("keeps Unicode spaces literal (pi >= 1.11) and offers the folded reading (both generations)", () => {
		expect(literal("a\u00A0b\u202Fc\u3000d.ts")).toBe(r(cwd, "a\u00A0b\u202Fc\u3000d.ts"));
		expect(targets("a\u00A0b\u202Fc\u3000d.ts")).toContain(r(cwd, "a b c d.ts"));
	});

	it("strips a bare @ exactly like pi < 1.11 did (it meant the cwd)", () => {
		// Regression: the old resolveToolPath stripped `@` even when it was the whole input, so `@` meant
		// the cwd. The exported wrapper and the legacy candidate must keep that, or a plugin that guards a
		// bare `@` would look at `<cwd>/@` instead of the directory pi reads.
		expect(resolveToolPath("@", cwd, home, "linux")).toBe(r(cwd));
		expect(possibleTargets("@", cwd, home, "linux").map((t) => t.path)).toContain(r(cwd));
		expect(pathSpellings("@")).toEqual(["@", ""]);
	});

	it("handles Windows shell paths and ~\\ on win32 only", () => {
		expect(norm(literal("/c/Users/me/x.ts", "win32"))).toContain("C:/Users/me/x.ts");
		expect(norm(literal("/mnt/d/proj/x.ts", "win32"))).toContain("D:/proj/x.ts");
		expect(norm(literal("/cygdrive/e/x", "win32"))).toContain("E:/x");
		expect(norm(literal("/c", "win32"))).toContain("C:");
		expect(norm(literal("//server/share/x", "win32"))).toMatch(/server\/share\/x/);
		expect(norm(literal("/usr/bin\\x", "win32"))).toContain("/usr/bin/x"); // has a backslash: left alone
		expect(norm(literal("/etc/hosts", "win32"))).toContain("/etc/hosts"); // not a drive path
		expect(norm(literal("~\\x", "win32"))).toContain("home/u/x");
		expect(literal("/c/Users/me/x.ts", "linux")).toBe(r("/c/Users/me/x.ts"));
	});
});

describe("contract: the guard covers pi's own path resolution", () => {
	const PI = join(import.meta.dir, "..", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "core", "tools", "path-utils.js");
	const r = (...p: string[]) => resolve(...p);

	// Spellings a model really types: plain, `@`-prefixed, ~, file://, Unicode spaces, and Windows forms.
	const INPUTS = [
		"a.ts", "dir/a.ts", "./a.ts", "../a.ts", "/abs/a.ts", "@a.ts", "@dir/a.ts", "@/abs/a.ts", "~", "~/x", "@~/x",
		"~other/x", "a\u00A0b.ts", "a\u202Fb.ts", "@a\u3000b.ts", pathToFileURL("/tmp/x y.ts").href, "dir//a.ts", "dir/../a.ts", "",
		// file:// spellings pi re-encodes per segment: encoded Unicode spaces, quotes, %, #, ? and %2F
		"file:///tmp/one%C2%A0two.txt", "file:///tmp/a%E3%80%80b.txt", "file:///tmp/Capture%20d%27ecran.txt",
		"file:///tmp/dir%C2%A0name/x.txt", "file:///tmp/100%25.txt", "file:///tmp/a%23b.txt", "file:///tmp/a%3Fb.txt",
		"file:///tmp/a%2Fb.txt", "file://%zz", "file:///tmp/caf%C3%A9.txt", "file:///tmp/x%20y/z%C2%A0w.txt",
	];

	it("pi's path-utils is where we expect it (if this fails, pi moved it: update the guard)", () => {
		expect(existsSync(PI)).toBe(true);
	});

	// pi throws for a handful of inputs (an encoded `/` in a file URL is one); the guard must not, and must
	// still enumerate the spellings it can. The helper turns pi's throw into `undefined`.
	const piSays = <T>(f: () => T): T | undefined => {
		try {
			return f();
		} catch {
			return undefined;
		}
	};

	it("every path pi's current resolver produces is a candidate the guard guards", async () => {
		const { resolveToCwd } = (await import(PI)) as { resolveToCwd: (p: string, cwd: string) => string };
		const cwd = mkdtempSync(join(tmpdir(), "pi-contract-"));
		try {
			for (const input of INPUTS) {
				const candidates = possibleTargets(input, cwd).map((t) => t.path);
				expect(candidates.length, JSON.stringify(input)).toBeGreaterThan(0); // never throws, never empty
				const theirs = piSays(() => resolveToCwd(input, cwd));
				if (theirs !== undefined) expect(candidates, JSON.stringify(input)).toContain(theirs);
			}
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
		expect(homedir().length).toBeGreaterThan(0);
	});

	it("every candidate pi's read tool tries (readCandidates) is a candidate the guard guards", async () => {
		const { readCandidates } = (await import(PI)) as {
			readCandidates?: (p: string, cwd: string) => { spelling: string; absolutePath: string }[];
		};
		// pi 1.11+ tries a list of spellings; if this disappears, the guard's candidate list needs reviewing.
		expect(typeof readCandidates).toBe("function");
		const cwd = mkdtempSync(join(tmpdir(), "pi-contract-"));
		try {
			for (const input of INPUTS) {
				const ours = new Set(possibleTargets(input, cwd).map((t) => t.path));
				for (const candidate of piSays(() => readCandidates!(input, cwd)) ?? []) {
					expect(ours.has(candidate.absolutePath), `${JSON.stringify(input)} → ${candidate.absolutePath}`).toBe(true);
				}
			}
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	it("keeps working where pi throws on an encoded slash in a file URL", () => {
		const input = "file:///tmp/a%2Fb.txt";
		expect(piSays(() => {
			// Same call pi's read makes first; Node rejects an encoded `/` in a file URL.
			const u = new URL(input);
			return fileURLToPath(u);
		})).toBeUndefined();
		const ours = possibleTargets(input, "/tmp");
		expect(ours.length).toBeGreaterThan(0); // fails open rather than throwing on every read
		expect(ours.every((t) => isAbsolute(t.path))).toBe(true);
	});

	it("covers every candidate readCandidates derives from an encoded-NBSP file URL", async () => {
		const { readCandidates } = (await import(PI)) as {
			readCandidates: (p: string, cwd: string) => { spelling: string; absolutePath: string }[];
		};
		// The reviewer's counterexample, verbatim; `/tmp` is not a drive path, so this case is POSIX-only.
		if (process.platform !== "win32") {
			const input = "file:///tmp/one%C2%A0two.txt";
			const pi = readCandidates(input, "/tmp").map((c) => c.absolutePath);
			expect(pi).toEqual(["/tmp/one\u00A0two.txt", "/tmp/one two.txt"]);
			expect(possibleTargets(input, "/tmp").map((t) => t.path)).toEqual(expect.arrayContaining(pi));
		}
		// The same shape in a temp dir, so Windows CI checks it too: the folded plain-space file must be
		// a candidate, or a large file would slip past the guard when named through the encoded spelling.
		const cwd = mkdtempSync(join(tmpdir(), "pi-url-"));
		try {
			const nbsp = "one\u00A0two.txt";
			const input = pathToFileURL(join(cwd, nbsp)).href;
			const pi = readCandidates(input, cwd).map((c) => c.absolutePath);
			expect(pi).toEqual([join(cwd, nbsp), join(cwd, "one two.txt")]);
			expect(possibleTargets(input, cwd).map((t) => t.path)).toEqual(expect.arrayContaining(pi));
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	it("pi < 1.11's strip-and-fold reading is a candidate too", () => {
		const cwd = "/work/proj";
		const home = "/home/u";
		const paths = (input: string) => possibleTargets(input, cwd, home, "linux").map((t) => t.path);
		// pi 1.6 resolved these with a leading `@` removed and Unicode spaces folded into plain ones.
		expect(paths("@a.ts")).toContain(r(cwd, "a.ts"));
		expect(paths("a\u00A0b.ts")).toContain(r(cwd, "a b.ts"));
		expect(paths("@~/x")).toContain(r(join(home, "x")));
		// …and pi 1.11+ reads the same input literally, so both are guarded.
		expect(paths("@a.ts")).toContain(r(cwd, "@a.ts"));
		expect(paths("@a.ts")[0]).toBe(r(cwd, "@a.ts")); // the literal reading comes first
	});
});

describe("possibleTargets: every reading of a spelling, with its macOS variants", () => {
	const cwd = "/work/proj";
	const home = "/home/u";
	const r = (...p: string[]) => resolve(...p);
	const paths = (input: string) => possibleTargets(input, cwd, home, "linux").map((t) => t.path);

	it("gives one spelling when both generations agree, and no repeats", () => {
		expect(pathSpellings("a/b.ts")).toEqual(["a/b.ts"]);
		expect(pathSpellings("@a/b.ts")).toEqual(["@a/b.ts", "a/b.ts"]);
		expect(pathSpellings("@")).toEqual(["@", ""]); // pi < 1.11 stripped even a bare `@`: it meant the cwd
		expect(pathSpellings("a\u202Fb")).toEqual(["a\u202Fb", "a b"]);
		const all = possibleTargets("a/b.ts", cwd, home, "linux").map((t) => t.path);
		expect(new Set(all).size).toBe(all.length);
		expect(all).toEqual([r(cwd, "a/b.ts")]); // no variants to add for a plain name
	});

	it("adds the macOS name variants pi's read tool falls back to", () => {
		const shot = resolveReadTargetVariantPaths("Screenshot 9.05 PM.png");
		expect(shot).toContain(r(cwd, "Screenshot 9.05\u202FPM.png"));
		const french = resolveReadTargetVariantPaths("Capture d'ecran.png");
		expect(french).toContain(r(cwd, "Capture d\u2019ecran.png"));
		const decomposed = resolveReadTargetVariantPaths("caf\u00e9.txt");
		expect(decomposed).toContain(r(cwd, "caf\u0065\u0301.txt"));
	});

	it("puts the literal reading first and the pre-1.11 one after it", () => {
		expect(paths("@a.ts")[0]).toBe(r(cwd, "@a.ts"));
		expect(paths("@a.ts")).toContain(r(cwd, "a.ts"));
		expect(pathSpellings("@a.ts")).toEqual(["@a.ts", "a.ts"]);
	});

	// The same variant list the guard builds, for the assertions above.
	function resolveReadTargetVariantPaths(input: string): string[] {
		return possibleTargets(input, cwd, home, "linux").map((t) => t.path);
	}
});

describe("countLinesCapped", () => {
	let dir: string;
	beforeEach(() => (dir = mkdtempSync(join(tmpdir(), "pi-count-"))));
	afterEach(() => rmSync(dir, { recursive: true, force: true }));
	const file = (content: string | Buffer) => {
		const p = join(dir, "f.txt");
		writeFileSync(p, content);
		return p;
	};

	it("counts like wc -l, plus an unterminated last line", async () => {
		expect(await countLinesCapped(file(""), 100)).toEqual({ lines: 0, capped: false });
		expect(await countLinesCapped(file("a"), 100)).toEqual({ lines: 1, capped: false });
		expect(await countLinesCapped(file("a\n"), 100)).toEqual({ lines: 1, capped: false }); // a trailing newline is not a line
		expect(await countLinesCapped(file("a\nb\nc"), 100)).toEqual({ lines: 3, capped: false });
		expect(await countLinesCapped(file("a\nb\nc\n"), 100)).toEqual({ lines: 3, capped: false });
		expect(await countLinesCapped(file("a\r\nb\r\n"), 100)).toEqual({ lines: 2, capped: false });
		expect(await countLinesCapped(file("\n\n\n"), 100)).toEqual({ lines: 3, capped: false });
	});

	it("is exact at the cap and flags anything beyond it (terminated or not)", async () => {
		expect(await countLinesCapped(file(lines(10)), 10)).toEqual({ lines: 10, capped: false });
		expect(await countLinesCapped(file(lines(10) + "\n"), 10)).toEqual({ lines: 10, capped: false });
		expect(await countLinesCapped(file(lines(11)), 10)).toEqual({ lines: 10, capped: true });
		expect(await countLinesCapped(file(lines(11) + "\n"), 10)).toEqual({ lines: 10, capped: true });
	});

	it("counts across read-chunk boundaries and never loads the whole file", async () => {
		const big = file("x\n".repeat(200_000)); // ~400 KB, several 64 KB chunks
		expect(await countLinesCapped(big, 1_000_000)).toEqual({ lines: 200_000, capped: false });
		const t = performance.now();
		expect(await countLinesCapped(big, 100)).toEqual({ lines: 100, capped: true });
		expect(performance.now() - t).toBeLessThan(500);
	});

	it("handles binary data and a file with no newline at all", async () => {
		expect(await countLinesCapped(file(Buffer.from([0, 255, 10, 0, 254])), 10)).toEqual({ lines: 2, capped: false });
		expect(await countLinesCapped(file("x".repeat(500_000)), 10)).toEqual({ lines: 1, capped: false });
	});

	it("rejects for a missing file or a directory (callers fail open)", async () => {
		await expect(countLinesCapped(join(dir, "nope"), 10)).rejects.toBeDefined();
		await expect(countLinesCapped(dir, 10)).rejects.toBeDefined();
	});
});

describe("matchesIgnore hardening", () => {
	it("collapses repeated stars and cannot be made to backtrack", () => {
		const long = "a/".repeat(2000) + "x";
		const t = performance.now();
		expect(matchesIgnore(long, ["*a*a*a*a*a*a*a*a*a*b", "**********a**********b"])).toBe(false);
		expect(performance.now() - t).toBeLessThan(300);
		expect(matchesIgnore("src/a.lock", ["**.lock"])).toBe(true);
	});

	it("ignores absurdly long patterns instead of compiling them", () => {
		expect(matchesIgnore("x", ["x".repeat(300)])).toBe(false);
	});
});

describe("pi-read-guard against pi's path forms and failure modes", () => {
	let work: string;
	let agent: string;
	let handlers: Record<string, Function>;
	let command: any;
	let notes: string[];
	let prev: string | undefined;
	const ctx = (hasUI = true) => ({ cwd: work, hasUI, ui: { notify: (m: string) => notes.push(m) } });
	const call = (input: any, c: any = ctx()) => handlers.tool_call({ toolName: "read", input }, c);

	beforeEach(async () => {
		work = mkdtempSync(join(tmpdir(), "pi-guard-work-"));
		agent = mkdtempSync(join(tmpdir(), "pi-guard-agent-"));
		prev = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = agent;
		notes = [];
		handlers = {};
		readGuard({ on: (e: string, f: Function) => (handlers[e] = f), registerCommand: (_: string, c: any) => (command = c) } as any);
		await handlers.session_start();
		writeFileSync(join(work, "big.txt"), lines(300));
		writeFileSync(join(work, "my file.txt"), lines(300));
	});

	afterEach(() => {
		if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prev;
		rmSync(work, { recursive: true, force: true });
		rmSync(agent, { recursive: true, force: true });
	});

	it("is NOT bypassed by @path, file:// URLs, ./path, dir/../path or Unicode spaces", async () => {
		for (const path of ["big.txt", "@big.txt", "./big.txt", "sub/../big.txt", pathToFileURL(join(work, "big.txt")).href, "my\u00A0file.txt", "@my\u202Ffile.txt"]) {
			expect((await call({ path }))?.block, path).toBe(true);
		}
	});

	it("/read-guard allow works for every spelling of the same file", async () => {
		await command.handler("allow @big.txt", ctx());
		for (const path of ["big.txt", "@big.txt", "./big.txt"]) expect(await call({ path }), path).toBeUndefined();
	});

	it("fails OPEN: a throwing or malformed event never blocks the tool (pi blocks on handler errors)", async () => {
		expect(await call(null)).toBeUndefined();
		expect(await call(undefined)).toBeUndefined();
		expect(await call({ path: 42 })).toBeUndefined();
		expect(await call({ path: ["big.txt"] })).toBeUndefined();
		expect(await call({ path: "file://%zz" })).toBeUndefined();
		const hostile: any = { hasUI: true, get cwd() { throw new Error("boom"); }, ui: {} };
		expect(await call({ path: "big.txt" }, hostile)).toBeUndefined();
		const noisy: any = { cwd: work, hasUI: true, ui: { notify: () => { throw new Error("ui down"); } } };
		expect(await call({ path: "big.txt" }, noisy)).toBeUndefined(); // even the notify failing must not block… or crash
	});

	it("the message reports the real line count: a trailing newline is not an extra line", async () => {
		writeFileSync(join(work, "terminated.txt"), lines(250) + "\n");
		writeFileSync(join(work, "unterminated.txt"), lines(250));
		expect((await call({ path: "terminated.txt" })).reason).toContain("has 250 lines");
		expect((await call({ path: "unterminated.txt" })).reason).toContain("has 250 lines");
	});

	it("handles a huge file in constant memory and says 'over N lines'", async () => {
		writeFileSync(join(agent, "read-guard.json"), JSON.stringify({ maxReadLines: 5 }));
		await handlers.session_start();
		writeFileSync(join(work, "huge.txt"), "x\n".repeat(50_000));
		const before = process.memoryUsage().rss;
		const r = await call({ path: "huge.txt" });
		expect(r.block).toBe(true);
		expect(r.reason).toContain("over 10005 lines");
		expect(process.memoryUsage().rss - before).toBeLessThan(50 * 1024 * 1024);
	});
});


describe("the guard blocks a big file reached through a macOS variant spelling", () => {
	let dir: string;
	beforeEach(() => (dir = mkdtempSync(join(tmpdir(), "pi-variants-"))));
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	it("the guard blocks a big file reached through a variant spelling", async () => {
		const handlers: Record<string, Function> = {};
		process.env.PI_CODING_AGENT_DIR = dir;
		readGuard({ on: (e: string, f: Function) => (handlers[e] = f), registerCommand: () => {} } as any);
		await handlers.session_start();
		writeFileSync(join(dir, "Screenshot 9.05\u202FPM.txt"), lines(500));
		const r = await handlers.tool_call({ toolName: "read", input: { path: "Screenshot 9.05 PM.txt" } }, { cwd: dir, hasUI: false });
		expect(r?.block).toBe(true);
		delete process.env.PI_CODING_AGENT_DIR;
	});
});

describe("resolveReadTarget: the macOS filename variants pi's read tool also tries", () => {
	let dir: string;
	beforeEach(() => (dir = mkdtempSync(join(tmpdir(), "pi-variants-"))));
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	it("returns the plain resolved path when it exists", () => {
		writeFileSync(join(dir, "a.txt"), "x");
		expect(resolveReadTarget("a.txt", dir)).toBe(join(dir, "a.txt"));
	});

	it("returns the plain resolved path when nothing matches (the tool will report it)", () => {
		expect(resolveReadTarget("missing.txt", dir)).toBe(join(dir, "missing.txt"));
	});

	it("finds the narrow-no-break-space AM/PM screenshot name", () => {
		const actual = join(dir, "Screenshot 10.30\u202FAM.png");
		writeFileSync(actual, "x");
		expect(resolveReadTarget("Screenshot 10.30 AM.png", dir)).toBe(actual);
	});

	it("finds the curly-quote variant", () => {
		const actual = join(dir, "Capture d\u2019ecran.png");
		writeFileSync(actual, "x");
		expect(resolveReadTarget("Capture d'ecran.png", dir)).toBe(actual);
	});

	it("finds the NFD variant and the combined NFD + curly-quote variant", () => {
		const nfd = "caf\u0065\u0301.txt";
		writeFileSync(join(dir, nfd), "x");
		expect(existsSync(resolveReadTarget("caf\u00e9.txt", dir))).toBe(true);
		const both = join(dir, "d\u2019\u0065\u0301cran.txt");
		writeFileSync(both, "x");
		expect(existsSync(resolveReadTarget("d'\u00e9cran.txt", dir))).toBe(true);
	});

	it("the guard blocks a big file reached through a variant spelling", async () => {
		const handlers: Record<string, Function> = {};
		process.env.PI_CODING_AGENT_DIR = dir;
		readGuard({ on: (e: string, f: Function) => (handlers[e] = f), registerCommand: () => {} } as any);
		await handlers.session_start();
		writeFileSync(join(dir, "Screenshot 9.05\u202FPM.txt"), lines(500));
		const r = await handlers.tool_call({ toolName: "read", input: { path: "Screenshot 9.05 PM.txt" } }, { cwd: dir, hasUI: false });
		expect(r?.block).toBe(true);
		delete process.env.PI_CODING_AGENT_DIR;
	});
});
