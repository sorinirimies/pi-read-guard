// The guard runs under pi < 1.11 (a leading `@` meant "the file after it", Unicode spaces
// folded) and pi >= 1.11 (both literal, plus the Unicode-space-folded form of each spelling),
// and a plugin cannot tell which host is running it. These tests pin the guard's answer for
// every reading: blocking is the safe direction, one candidate is enough, and nothing a single
// candidate says (ignored, allowed, binary, unreadable) may exempt a different candidate.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import readGuard from "../extensions/read-guard.ts";

const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n");
/** A file that is binary by content: a NUL byte in the first 8 KB. */
const binary = (n = 400) => Buffer.concat([Buffer.from([0x89, 0x50, 0x00, 0x0a]), Buffer.from("x\n".repeat(n))]);

describe("both pi generations: every reading of a path is guarded", () => {
	let work: string;
	let agent: string;
	let handlers: Record<string, Function>;
	let command: any;
	let notes: string[];
	let prev: string | undefined;

	const ctx = (hasUI = true) => ({ cwd: work, hasUI, ui: { notify: (m: string) => notes.push(m) } });
	const read = (input: any, c: any = ctx()) => handlers.tool_call({ toolName: "read", input }, c);
	const write = (name: string, content: string | Buffer) => writeFileSync(join(work, name), content);
	const ignore = async (patterns: string[]) => {
		writeFileSync(join(agent, "read-guard.json"), JSON.stringify({ ignore: patterns }));
		await handlers.session_start();
	};

	beforeEach(async () => {
		work = mkdtempSync(join(tmpdir(), "pi-identity-work-"));
		agent = mkdtempSync(join(tmpdir(), "pi-identity-agent-"));
		prev = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = agent;
		notes = [];
		handlers = {};
		readGuard({
			on: (e: string, h: Function) => (handlers[e] = h),
			registerCommand: (_: string, c: any) => (command = c),
		} as any);
		await handlers.session_start();
	});

	afterEach(() => {
		if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prev;
		rmSync(work, { recursive: true, force: true });
		rmSync(agent, { recursive: true, force: true });
	});

	it("blocks `@x` when only the stripped reading is large (pi < 1.11 reads that one)", async () => {
		write("x.txt", lines(300)); // the file pi < 1.11 opens for `@x.txt`
		write("@x.txt", lines(3)); // the file pi >= 1.11 opens for `@x.txt`
		expect((await read({ path: "@x.txt" }))?.block).toBe(true);
	});

	it("blocks `@x` when only the literal reading is large (pi >= 1.11 reads that one)", async () => {
		write("@y.txt", lines(300));
		write("y.txt", lines(3));
		expect((await read({ path: "@y.txt" }))?.block).toBe(true);
	});

	it("names the reading that is large when it is not the one as written", async () => {
		write("z.txt", lines(300));
		write("@z.txt", lines(3));
		const blocked = await read({ path: "@z.txt" });
		expect(blocked?.reason).toContain(`(that is ${join(work, "z.txt")})`);
		// …and a plain path the guard agrees with is named plainly, as before.
		const plain = await read({ path: "z.txt" });
		expect(plain?.reason).toContain(`"z.txt" has 300 lines`);
		expect(plain?.reason).not.toContain("that is");
	});

	it("does not block when no reading is large", async () => {
		write("@c.txt", lines(3));
		write("c.txt", lines(4));
		expect(await read({ path: "@c.txt" })).toBeUndefined();
	});

	it("blocks when both readings are large", async () => {
		write("@d.txt", lines(300));
		write("d.txt", lines(400));
		expect((await read({ path: "@d.txt" }))?.block).toBe(true);
	});

	it("is not bypassed by the folded spelling of a Unicode-space name", async () => {
		write("my file.txt", lines(300));
		// pi >= 1.11 also tries the folded form, so `@my<U+3000>file.txt` may mean `@my file.txt`…
		write("@my file.txt", lines(3));
		expect((await read({ path: "@my\u3000file.txt" }))?.block).toBe(true);
		// …and `my file.txt` is large, so the folded-and-stripped reading blocks it too.
		expect((await read({ path: "my\u00A0file.txt" }))?.block).toBe(true);
	});

	it("judges ignore per reading: ignoring the literal name does not exempt the stripped one", async () => {
		await ignore(["@e.txt"]);
		write("@e.txt", lines(300));
		write("e.txt", lines(300));
		expect((await read({ path: "@e.txt" }))?.block).toBe(true);
	});

	it("judges ignore per reading: ignoring the stripped name does not exempt the literal one", async () => {
		await ignore(["f.txt"]);
		write("@f.txt", lines(300));
		write("f.txt", lines(300));
		expect((await read({ path: "@f.txt" }))?.block).toBe(true);
		expect(await read({ path: "f.txt" })).toBeUndefined(); // that one really is ignored
	});

	it("a binary reading does not exempt a text reading of the same spelling", async () => {
		write("@g.txt", binary()); // binary by content: skipped on its own
		write("g.txt", lines(300)); // text, large
		expect((await read({ path: "@g.txt" }))?.block).toBe(true);
	});

	it("a text reading does not exempt a binary one", async () => {
		write("@h.txt", lines(300));
		write("h.txt", binary());
		expect((await read({ path: "@h.txt" }))?.block).toBe(true);
	});

	it("an unreadable reading does not exempt another reading", async () => {
		mkdirSync(join(work, "@i.txt")); // a directory: isBinary/countLinesCapped fail for it
		write("i.txt", lines(300));
		expect((await read({ path: "@i.txt" }))?.block).toBe(true);
	});

	it("allow is persistent for the session (not one-shot), and covers the spelling the user typed", async () => {
		write("@j.txt", lines(300));
		write("j.txt", lines(300));
		await command.handler("allow @j.txt", ctx());
		expect(await read({ path: "@j.txt" })).toBeUndefined();
		expect(await read({ path: "@j.txt" })).toBeUndefined(); // still allowed: not one-shot
		// Both files exist, so the spelling is ambiguous: the grant covers `@j.txt`, not the sibling `j.txt`.
		expect((await read({ path: "j.txt" }))?.block).toBe(true);
	});

	it("an unambiguous grant covers the other spelling of the same file", async () => {
		write("u.txt", lines(300)); // nothing else answers to `@u.txt`, so the spelling names one file
		await command.handler("allow @u.txt", ctx());
		expect(await read({ path: "@u.txt" })).toBeUndefined();
		expect(await read({ path: "u.txt" })).toBeUndefined();
		expect(await read({ path: "./u.txt" })).toBeUndefined();
	});

	it("allow of an ambiguous spelling does not leak to the sibling `@` file, and the converse", async () => {
		write("v.txt", lines(300));
		write("@v.txt", lines(300));
		await command.handler("allow v.txt", ctx());
		expect(await read({ path: "v.txt" })).toBeUndefined();
		expect((await read({ path: "@v.txt" }))?.block).toBe(true); // distinct file, not granted
	});

	it("allow of a Unicode-space spelling does not leak to the folded sibling, and the converse", async () => {
		write("a\u00A0b.txt", lines(300));
		write("a b.txt", lines(300));
		await command.handler("allow a\u00A0b.txt", ctx());
		expect(await read({ path: "a\u00A0b.txt" })).toBeUndefined();
		expect((await read({ path: "a b.txt" }))?.block).toBe(true); // the other file
	});

	it("allow of an ascii-apostrophe name does not leak to the curly sibling, and the converse", async () => {
		write("Capture d'ecran.txt", lines(300));
		write("Capture d\u2019ecran.txt", lines(300));
		await command.handler("allow Capture d'ecran.txt", ctx());
		expect(await read({ path: "Capture d'ecran.txt" })).toBeUndefined();
		expect((await read({ path: "Capture d\u2019ecran.txt" }))?.block).toBe(true); // the curly file
	});

	it("allow of the curly spelling does not leak to the ascii sibling", async () => {
		write("Capture d'ecran.txt", lines(300));
		write("Capture d\u2019ecran.txt", lines(300));
		await command.handler("allow Capture d\u2019ecran.txt", ctx());
		expect(await read({ path: "Capture d\u2019ecran.txt" })).toBeUndefined();
		expect((await read({ path: "Capture d'ecran.txt" }))?.block).toBe(true); // variants go ascii -> curly only
	});

	it("a grant does not leak across working directories", async () => {
		// Same spelling, two directories: each is a different file, and the grant was for one of them.
		const other = mkdtempSync(join(tmpdir(), "pi-identity-other-"));
		try {
			write("report.txt", lines(300));
			writeFileSync(join(other, "report.txt"), lines(300));
			await command.handler("allow report.txt", ctx());
			expect(await read({ path: "report.txt" })).toBeUndefined(); // in `work`: the approved file
			expect((await read({ path: "report.txt" }, { ...ctx(), cwd: other }))?.block).toBe(true); // other dir
		} finally {
			rmSync(other, { recursive: true, force: true });
		}
	});

	it("a grant made for one file does not cover a sibling created later", async () => {
		// `Capture d'ecran.txt` is the only file, so the grant approves exactly it…
		write("Capture d'ecran.txt", lines(300));
		await command.handler("allow Capture d'ecran.txt", ctx());
		expect(await read({ path: "Capture d'ecran.txt" })).toBeUndefined();
		// …then the curly sibling appears, large. It was never approved, so no read that could be it is allowed:
		// the guard does not guess, and the spelling is ambiguous again until it is allowed with both present.
		write("Capture d\u2019ecran.txt", lines(300));
		expect((await read({ path: "Capture d\u2019ecran.txt" }))?.block).toBe(true);
		expect((await read({ path: "Capture d'ecran.txt" }))?.block).toBe(true);
		// Allowing the spelling again, with both files present, is explicit about which it means: that spelling.
		await command.handler("allow Capture d'ecran.txt", ctx());
		expect(notes.at(-1)).toContain("ambiguous (2 files)");
		expect(await read({ path: "Capture d'ecran.txt" })).toBeUndefined();
		expect((await read({ path: "Capture d\u2019ecran.txt" }))?.block).toBe(true);
	});

	it("a grant for an `@` spelling does not cover the literal sibling created later", async () => {
		write("w.txt", lines(300)); // only `w.txt` exists, so `@w.txt` names it unambiguously
		await command.handler("allow @w.txt", ctx());
		expect(await read({ path: "@w.txt" })).toBeUndefined();
		write("@w.txt", lines(300)); // the literal `@w.txt` now exists too, and was never approved
		expect((await read({ path: "@w.txt" }))?.block).toBe(true);
		expect(await read({ path: "w.txt" })).toBeUndefined();
	});

	it("keeps the ability to allow a path that does not exist yet", async () => {
		await command.handler("allow later.txt", ctx());
		expect(notes.at(-1)).toContain("does not exist yet");
		write("later.txt", lines(300)); // created after the grant: the user asked for this name
		expect(await read({ path: "later.txt" })).toBeUndefined();
		expect(await read({ path: "./later.txt" })).toBeUndefined(); // the same one file, another spelling
	});

	it("allow of one file does not exempt another", async () => {
		write("k.txt", lines(300));
		write("@l.txt", lines(300));
		write("l.txt", lines(300));
		await command.handler("allow k.txt", ctx());
		expect(await read({ path: "k.txt" })).toBeUndefined();
		expect((await read({ path: "@l.txt" }))?.block).toBe(true);
		expect((await read({ path: "l.txt" }))?.block).toBe(true); // and its other reading too
	});

	it("offset or limit still budgets every reading", async () => {
		write("@m.txt", lines(300));
		write("m.txt", lines(300));
		expect(await read({ path: "@m.txt", limit: 50 })).toBeUndefined();
		expect(await read({ path: "@m.txt", offset: 10 })).toBeUndefined();
	});

	it("says 'allowed for this session' when a grant is made, and marks an ambiguous one", async () => {
		write("n.txt", lines(300));
		await command.handler("allow n.txt", ctx());
		expect(notes.at(-1)).toContain("full read of n.txt allowed for this session");
		expect(notes.at(-1)).not.toContain("ambiguous");
		write("@n.txt", lines(300));
		await command.handler("allow @n.txt", ctx());
		expect(notes.at(-1)).toContain("ambiguous (2 files)");
	});
});

describe("file:// URLs: every spelling pi re-encodes is guarded", () => {
	let work: string;
	let agent: string;
	let handlers: Record<string, Function>;
	let prev: string | undefined;
	const ctx = () => ({ cwd: work, hasUI: false, ui: { notify: () => {} } });
	const read = (path: string) => handlers.tool_call({ toolName: "read", input: { path } }, ctx());
	const write = (name: string, content: string) => {
		mkdirSync(join(work, name, ".."), { recursive: true });
		writeFileSync(join(work, name), content);
	};

	beforeEach(async () => {
		work = mkdtempSync(join(tmpdir(), "pi-url-work-"));
		agent = mkdtempSync(join(tmpdir(), "pi-url-agent-"));
		prev = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = agent;
		handlers = {};
		readGuard({ on: (e: string, h: Function) => (handlers[e] = h), registerCommand: () => {} } as any);
		await handlers.session_start();
	});

	afterEach(() => {
		if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prev;
		rmSync(work, { recursive: true, force: true });
		rmSync(agent, { recursive: true, force: true });
	});

	it("blocks when an encoded NBSP URL names a large file with a plain space", async () => {
		write("one two.txt", lines(300));
		const url = pathToFileURL(join(work, "one\u00A0two.txt")).href; // …one%C2%A0two.txt
		expect((await read(url))?.block).toBe(true);
	});

	it("blocks when an encoded U+3000 URL names a large plain-space file", async () => {
		write("a b.txt", lines(300));
		const url = pathToFileURL(join(work, "a\u3000b.txt")).href; // …a%E3%80%80b.txt
		expect((await read(url))?.block).toBe(true);
	});

	it("blocks when an encoded apostrophe URL names a large curly-quote file", async () => {
		write("Capture d\u2019ecran.txt", lines(300));
		const url = pathToFileURL(join(work, "Capture d'ecran.txt")).href; // …d%27ecran.txt
		expect((await read(url))?.block).toBe(true);
	});

	it("varies folder names too, not only the last segment", async () => {
		write(join("dir name", "x.txt"), lines(300));
		const url = pathToFileURL(join(work, "dir\u00A0name", "x.txt")).href; // …dir%C2%A0name/x.txt
		expect((await read(url))?.block).toBe(true);
	});

	it("does not block, and does not throw, when nothing exists or the URL is malformed", async () => {
		expect(await read(pathToFileURL(join(work, "missing.txt")).href)).toBeUndefined();
		expect(await read("file://%zz")).toBeUndefined();
		expect(await read("file:///tmp/a%2Fb.txt")).toBeUndefined(); // Node rejects it; the guard fails open
	});
});
