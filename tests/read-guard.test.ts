import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import readGuard, { blockReason, hasBulkRead } from "../extensions/read-guard.ts";

describe("pi-read-guard", () => {
	let testDir: string;
	let handlers: Record<string, Function> = {};
	let commands: Record<string, any> = {};
	let notified: string[] = [];

	const mockPi = {
		on: (event: string, handler: Function) => {
			handlers[event] = handler;
		},
		registerCommand: (name: string, def: any) => {
			commands[name] = def;
		},
	};

	const makeCtx = () => ({
		cwd: testDir,
		hasUI: true,
		ui: {
			notify: (msg: string) => notified.push(msg),
		},
	});

	beforeEach(async () => {
		testDir = mkdtempSync(join(tmpdir(), "pi-read-guard-test-"));
		handlers = {};
		commands = {};
		notified = [];
		readGuard(mockPi as any);
		if (handlers.session_start) {
			await handlers.session_start();
		}
	});

	afterEach(() => {
		rmSync(testDir, { recursive: true, force: true });
	});

	it("allows reading small files without limit (<= 200 lines)", async () => {
		const filePath = join(testDir, "small.txt");
		writeFileSync(filePath, "line 1\nline 2\nline 3\n");

		const res = await handlers.tool_call(
			{ toolName: "read", input: { path: "small.txt" } },
			makeCtx(),
		);
		expect(res).toBeUndefined();
	});

	it("blocks full reading of large files (> 200 lines) without limit/offset", async () => {
		const filePath = join(testDir, "large.txt");
		const content = Array.from({ length: 300 }, (_, i) => `line ${i + 1}`).join("\n");
		writeFileSync(filePath, content);

		const res = await handlers.tool_call(
			{ toolName: "read", input: { path: "large.txt" } },
			makeCtx(),
		);
		expect(res).toBeDefined();
		expect(res?.block).toBe(true);
		expect(res?.reason).toContain("exceeds maxReadLines");
		expect(notified.length).toBe(1);
	});

	it("allows reading large files if limit is specified", async () => {
		const filePath = join(testDir, "large.txt");
		const content = Array.from({ length: 300 }, (_, i) => `line ${i + 1}`).join("\n");
		writeFileSync(filePath, content);

		const res = await handlers.tool_call(
			{ toolName: "read", input: { path: "large.txt", limit: 50, offset: 1 } },
			makeCtx(),
		);
		expect(res).toBeUndefined();
	});

	it("ignores non-read tools", async () => {
		const filePath = join(testDir, "large.txt");
		const content = Array.from({ length: 300 }, (_, i) => `line ${i + 1}`).join("\n");
		writeFileSync(filePath, content);

		const res = await handlers.tool_call(
			{ toolName: "edit", input: { path: "large.txt" } },
			makeCtx(),
		);
		expect(res).toBeUndefined();
	});

	it("respects /read-guard allow <path>", async () => {
		const filePath = join(testDir, "large.txt");
		const content = Array.from({ length: 300 }, (_, i) => `line ${i + 1}`).join("\n");
		writeFileSync(filePath, content);

		await commands["read-guard"].handler("allow large.txt", makeCtx());

		const res = await handlers.tool_call(
			{ toolName: "read", input: { path: "large.txt" } },
			makeCtx(),
		);
		expect(res).toBeUndefined();
	});

	it("respects /read-guard off and on", async () => {
		const filePath = join(testDir, "large.txt");
		const content = Array.from({ length: 300 }, (_, i) => `line ${i + 1}`).join("\n");
		writeFileSync(filePath, content);

		await commands["read-guard"].handler("off", makeCtx());
		let res = await handlers.tool_call(
			{ toolName: "read", input: { path: "large.txt" } },
			makeCtx(),
		);
		expect(res).toBeUndefined();

		await commands["read-guard"].handler("on", makeCtx());
		res = await handlers.tool_call(
			{ toolName: "read", input: { path: "large.txt" } },
			makeCtx(),
		);
		expect(res).toBeDefined();
		expect(res?.block).toBe(true);
	});
});

describe("pi-read-guard with pi-dispatcher", () => {
	it("hasBulkRead is true only when the tool is active, and never throws", () => {
		expect(hasBulkRead({ getActiveTools: () => ["read", "bulk_read"] })).toBe(true);
		expect(hasBulkRead({ getActiveTools: () => ["read"] })).toBe(false);
		expect(hasBulkRead({})).toBe(false);
		expect(hasBulkRead({ getActiveTools: () => { throw new Error("x"); } })).toBe(false);
	});

	it("the block reason points to bulk_read when it exists, and still names the slice and the escape hatch", () => {
		const withTool = blockReason("a.ts", "300 lines", 200, true);
		expect(withTool).toContain("bulk_read");
		expect(withTool).toContain("offset and limit");
		expect(withTool).toContain("/read-guard allow a.ts");
		const without = blockReason("a.ts", "300 lines", 200, false);
		expect(without).not.toContain("bulk_read");
		expect(without).toContain("Do not read large files entirely");
	});

	it("a real block mentions bulk_read when pi-dispatcher is loaded", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-read-guard-bulk-"));
		writeFileSync(join(dir, "big.txt"), Array.from({ length: 300 }, (_, i) => `l${i}`).join("\n"));
		const handlers: Record<string, Function> = {};
		readGuard({ on: (e: string, h: Function) => (handlers[e] = h), registerCommand: () => {}, getActiveTools: () => ["read", "bulk_read"] } as any);
		await handlers.session_start!();
		const res = await handlers.tool_call!({ toolName: "read", input: { path: "big.txt" } }, { cwd: dir, hasUI: false, ui: { notify() {} } });
		expect(res.block).toBe(true);
		expect(res.reason).toContain("bulk_read");
		rmSync(dir, { recursive: true, force: true });
	});
});
