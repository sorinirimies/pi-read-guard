/**
 * pi-read-guard — prevent full-file reads on large files to cut input tokens.
 *
 * Zero prompt tokens: enforcement happens in a `tool_call` hook.
 *
 * Rules:
 *   1. `read` on existing file > `maxReadLines` (default 200) without `limit` or `offset`
 *      is blocked.
 *   2. Recommends using `offset`/`limit` or `rg`/`codegraph_search` instead.
 *
 * Commands:
 *   /read-guard               status + block count
 *   /read-guard off | on      disable / enable for this session
 *   /read-guard allow <path>  allow one full-file read of <path> this session
 *
 * Config: <agent dir>/read-guard.json
 *   { "maxReadLines": 200, "ignore": ["*.md", "*.json"] }
 */

import { existsSync } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

interface Config {
	maxReadLines: number;
	ignore: string[];
}

const DEFAULTS: Config = { maxReadLines: 200, ignore: [] };

/** Where pi keeps its config: PI_CODING_AGENT_DIR, then $XDG_CONFIG_HOME/pi/agent, then ~/.pi/agent. */
export function resolveAgentDir(env: Record<string, string | undefined>, home: string): string {
	if (env.PI_CODING_AGENT_DIR) return env.PI_CODING_AGENT_DIR;
	if (env.XDG_CONFIG_HOME) return join(env.XDG_CONFIG_HOME, "pi", "agent");
	return join(home, ".pi", "agent");
}

const agentDir = () => resolveAgentDir(process.env, homedir());

async function loadConfig(): Promise<Config> {
	try {
		const p = JSON.parse(await readFile(join(agentDir(), "read-guard.json"), "utf8"));
		return {
			maxReadLines:
				Number.isFinite(p.maxReadLines) && p.maxReadLines > 0 ? p.maxReadLines : DEFAULTS.maxReadLines,
			ignore: Array.isArray(p.ignore) ? p.ignore.filter((x: unknown) => typeof x === "string") : [],
		};
	} catch {
		return { ...DEFAULTS };
	}
}

/** Minimal glob (`*` = anything except `/`, `?` = one such character) against the path or its basename. */
export function matchesIgnore(path: string, patterns: string[]): boolean {
	return patterns.some((pat) => {
		if (pat.length > 256) return false; // absurd pattern: ignore it rather than risk slow matching
		const body = pat.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*+/g, "*").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]");
		const re = new RegExp(`^${body}$`);
		return re.test(path) || re.test(basename(path));
	});
}


// ---------------------------------------------------------------------------
// Path handling — pi changed how its read tool reads a path between 1.6 and 1.12:
// up to 1.10 a leading `@` was stripped (it meant "the file after it") and Unicode
// spaces were folded into plain ones; from 1.11 both are literal, and 1.12 asks the
// file system about a list of spellings (the path as written, the macOS name
// variants, and the Unicode-space-folded form of each) instead of transforming one.
//
// A plugin cannot tell which host runs it: `import.meta.resolve` and a `node_modules`
// walk both find the *plugin's own* copy of pi, which may be an older version than the
// executing one. So the guard does not guess. It resolves every reading of the input
// that either generation may take and guards all of them; the host reads exactly one.
// Blocking is the safe direction, and the cost is a false block when a literal `@x`
// exists next to an unrelated `x` that is large (see "False blocks" in the README).
// ---------------------------------------------------------------------------

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

function normalizeWindowsShellPath(filePath: string): string {
	if (!filePath.startsWith("/") || filePath.startsWith("//") || filePath.includes("\\")) return filePath;
	const m = filePath.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
	if (!m) return filePath;
	return `${m[1].toUpperCase()}:\\${m[2]?.replaceAll("/", "\\") ?? ""}`;
}

/** The path maths pi applies to one spelling: `~`, `file://` URLs, Windows shell paths, absolute vs cwd. */
function resolveSpelling(
	input: string,
	cwd: string,
	home: string,
	platform: string,
): string {
	let p = input;
	if (platform === "win32") p = normalizeWindowsShellPath(p);
	if (p === "~") p = home;
	else if (p.startsWith("~/") || (platform === "win32" && p.startsWith("~\\"))) p = join(home, p.slice(2));
	if (/^file:\/\//.test(p)) {
		try {
			p = fileURLToPath(p);
		} catch {
			/* malformed URL: leave as is; the tool will report it */
		}
	}
	return isAbsolute(p) ? resolve(p) : resolve(cwd, p);
}

/**
 * pi < 1.11's rewriting of a spelling: a leading `@` meant "the file after it" — stripped even when it is the
 * whole input, so a bare `@` resolved to the cwd — and Unicode spaces were plain ones.
 */
function legacySpelling(input: string): string {
	const withoutAt = input.startsWith("@") ? input.slice(1) : input;
	return withoutAt.replace(UNICODE_SPACES, " ");
}

/** pi >= 1.11's one rewrite: from 1.11 on the `@` is literal, but Unicode spaces are still folded (pi's `forms`). */
function foldedSpelling(input: string): string {
	return input.replace(UNICODE_SPACES, " ");
}

/**
 * The spellings the two pi generations read `input` as, in that order: pi >= 1.11 reads it literally and also
 * tries its Unicode-space-folded form; pi < 1.11 strips the `@` as well as folding. Duplicates are dropped, so
 * a plain path gives one entry.
 */
export function pathSpellings(input: string): string[] {
	return [...new Set([input, foldedSpelling(input), legacySpelling(input)])];
}

/** One path `input` may name, and the spelling that produced it. */
export interface PathTarget {
	/** The spelling handed to the path maths: the path as written, or a variant of it. */
	spelling: string;
	/** The absolute path that spelling names. */
	path: string;
}

/**
 * The names macOS may hold where the model typed something else: a narrow no-break space before AM/PM in
 * screenshot names, decomposed (NFD) accents, and a curly apostrophe (`Capture d'écran`). pi's read tool
 * tries these in this order, for the path as written and for its Unicode-space-folded form.
 */
function nameVariants(filePath: string): string[] {
	const decomposed = filePath.normalize("NFD");
	return [
		filePath,
		filePath.replace(/ (AM|PM)\./gi, "\u202F$1."),
		decomposed,
		filePath.replace(/'/g, "\u2019"),
		decomposed.replace(/'/g, "\u2019"),
	];
}

/** pi's `forms()`: a name's variants, then the variants of the name with its Unicode spaces folded. */
function nameForms(name: string): string[] {
	return [...nameVariants(name), ...nameVariants(name.replace(UNICODE_SPACES, " "))];
}

/**
 * The other `file://` spellings pi 1.12 derives, copied from its `urlForms()`: every path segment is decoded,
 * its forms are taken (so `%C2%A0` can fold to a plain space, `%27` to a curly quote, and accents to NFD) and
 * each form is written back percent-encoded, keeping the host and a drive (`C:`) as they are. A name whose
 * percent-encoding is malformed makes pi skip the forms entirely, and so do we.
 *
 * This matters: `file:///tmp/one%C2%A0two.txt` can name the file `one two.txt`, which no string-level variant
 * of the URL would ever produce.
 */
function urlForms(href: string): string[] {
	let url: URL;
	let names: string[][];
	try {
		url = new URL(href);
		names = url.pathname.split("/").map((name) => nameForms(decodeURIComponent(name)));
	} catch {
		return []; // malformed URL or malformed escape: pi reports it as before, and tries no form
	}
	const changed = new Set<string>();
	for (let form = 1; form < names[0].length; form++) {
		if (names.every((name) => name[form] === name[0])) continue;
		const varied = new URL(url);
		varied.pathname = names.map((name) => encodeURIComponent(name[form]).replace(/%3A/gi, ":")).join("/");
		changed.add(varied.href);
	}
	return [...changed];
}

/**
 * Every path `input` may name under either pi generation, the literal reading first, without repeats.
 * Both host generations are covered: pi >= 1.11 varies the spelling (and, for a `file://` URL, every segment's
 * percent-encoded forms) and resolves each variant; pi < 1.11 resolves first and then varies the path. Both
 * routes are taken.
 */
export function possibleTargets(
	input: string,
	cwd: string,
	home: string = homedir(),
	platform: string = process.platform,
): PathTarget[] {
	const seen = new Map<string, PathTarget>();
	const add = (spelling: string, path: string) => {
		if (!seen.has(path)) seen.set(path, { spelling, path });
	};
	for (const spelling of pathSpellings(input)) {
		// pi 1.12: the URL as written, then every form its segments can be written back as.
		const spellings = spelling.startsWith("file://") ? [spelling, ...urlForms(spelling)] : [spelling];
		for (const written of spellings) {
			for (const varied of nameVariants(written)) add(varied, resolveSpelling(varied, cwd, home, platform));
			for (const varied of nameVariants(resolveSpelling(written, cwd, home, platform))) add(written, varied);
		}
	}
	return [...seen.values()];
}

/**
 * `input` resolved the way pi < 1.11 did (`@` stripped, Unicode spaces folded) — the single path this guard
 * used on its own before it learned both generations. Kept for callers and tests that want that one reading.
 */
export function resolveToolPath(
	input: string,
	cwd: string,
	home: string = homedir(),
	platform: string = process.platform,
): string {
	return resolveSpelling(legacySpelling(input), cwd, home, platform);
}

/**
 * The single file pi < 1.11's `read` tool opened for `raw`: normal resolution, then the macOS filename
 * variants (narrow no-break space before AM/PM, NFD, curly quotes). The guard itself guards every candidate
 * of `possibleTargets`; this is the best single guess, kept for callers and tests.
 */
export function resolveReadTarget(raw: string, cwd: string): string {
	const resolved = resolveToolPath(raw, cwd);
	if (existsSync(resolved)) return resolved;
	const curly = (v: string) => v.replace(/'/g, "\u2019");
	const nfd = resolved.normalize("NFD");
	const candidates = [resolved.replace(/ (AM|PM)\./gi, "\u202F$1."), nfd, curly(resolved), curly(nfd)];
	for (const c of candidates) if (c !== resolved && existsSync(c)) return c;
	return resolved;
}

/**
 * Count lines without loading the file: constant memory, and it stops as soon as `cap` is
 * exceeded. Counts like `wc -l`, plus an unterminated last line. `lines` is exact unless `capped`.
 */
export async function countLinesCapped(path: string, cap: number): Promise<{ lines: number; capped: boolean }> {
	const fh = await open(path, "r");
	try {
		const buf = Buffer.allocUnsafe(64 * 1024);
		let newlines = 0;
		let size = 0;
		let lastByte = 0;
		for (;;) {
			const { bytesRead } = await fh.read(buf, 0, buf.length, null);
			if (bytesRead === 0) break;
			size += bytesRead;
			for (let i = 0; i < bytesRead; i++) if (buf[i] === 10) newlines++;
			lastByte = buf[bytesRead - 1];
			if (newlines > cap) return { lines: cap, capped: true }; // at least `newlines` lines: past the cap
		}
		const lines = size === 0 ? 0 : newlines + (lastByte === 10 ? 0 : 1);
		return lines > cap ? { lines: cap, capped: true } : { lines, capped: false };
	} finally {
		await fh.close();
	}
}

/** Files pi shows as images or documents: a "line" count means nothing for them. */
const BINARY_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".tif", ".tiff", ".heic", ".avif", ".pdf"]);

/**
 * Is this a binary file (an image, a PDF, any file with a NUL byte near the start)? Such files are never "large
 * text": their newline bytes are noise, and blocking an image read would break screenshots.
 */
export async function isBinary(path: string): Promise<boolean> {
	if (BINARY_EXTENSIONS.has(extname(path).toLowerCase())) return true;
	const fh = await open(path, "r");
	try {
		const buf = Buffer.alloc(8192);
		const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
		return buf.subarray(0, bytesRead).includes(0);
	} finally {
		await fh.close();
	}
}

/** Lines counted exactly up to this many beyond the limit; past that the message says "over N". */
const COUNT_HEADROOM = 10_000;

/**
 * Is pi-junior's `bulk_read` tool active? Then the block message points to it too, so the two plugins never give
 * conflicting advice: a cheaper worker model reads the file and only its answer enters the context.
 */
export function hasBulkRead(pi: { getActiveTools?: () => string[] }): boolean {
	try {
		return pi.getActiveTools?.().includes("bulk_read") === true;
	} catch {
		return false;
	}
}

export function blockReason(
	raw: string,
	size: string,
	maxReadLines: number,
	bulkRead: boolean,
	resolved?: string,
): string {
	const advice = bulkRead
		? "To understand or summarise it, call `bulk_read` (a cheaper worker model reads it and only its answer comes back). To edit it, use `read` with offset and limit (e.g. limit=100), "
		: "Do not read large files entirely. Use `read` with offset and limit (e.g. limit=100), ";
	// When the offending candidate is not the path as written (`@a.ts` may mean `@a.ts` or `a.ts`), say which
	// file is actually that large, so a false block on the other reading is obvious.
	const named = resolved === undefined ? `"${raw}"` : `"${raw}" (that is ${resolved})`;
	return (
		`${named} has ${size} (exceeds maxReadLines=${maxReadLines}). ` +
		advice +
		"or use `rg` / `codegraph_search` to locate relevant sections first. " +
		`To read the full file, ask the user to run /read-guard allow ${raw}.`
	);
}

/**
 * One `/read-guard allow`: the spelling the user typed, the working directory it was typed in, the files it
 * approved, and whether it approved a spelling rather than a file.
 */
export interface Grant {
	/** The path exactly as the user typed it. */
	raw: string;
	/** The working directory that spelling was resolved in (absolute): a grant never crosses directories. */
	cwd: string;
	/** The files approved: the ones that existed, or — for a path that names nothing yet — its readings. */
	paths: Set<string>;
	/**
	 * True when the grant approves a spelling rather than one file: several distinct existing files answered to
	 * it, or nothing existed yet and the name itself has several readings (`@x`). It then covers that spelling
	 * only, so it can never hand out a sibling file (a literal `@x`, a curly `d'ecran`) that the same spelling
	 * merely might have meant.
	 */
	scopedToRaw: boolean;
}

/**
 * One grant covers a read when it was made in the same directory, every file the current spelling can name is
 * one the grant approved, and either the spelling is the one approved or the grant approved a single file
 * (so any spelling of that file is fine). A file created after the grant is never covered: it was not approved.
 */
export function grantCovers(grant: Grant, raw: string, cwd: string, existing: string[]): boolean {
	if (grant.cwd !== resolve(cwd)) return false;
	if (!existing.every((path) => grant.paths.has(path))) return false;
	return grant.raw === raw || !grant.scopedToRaw;
}

export default function readGuard(pi: ExtensionAPI) {
	let config: Config = { ...DEFAULTS };
	let enabled = true;
	let blocked = 0;
	const granted: Grant[] = [];

	pi.on("session_start", async () => {
		config = await loadConfig();
		enabled = true;
		blocked = 0;
		granted.length = 0;
	});

	/**
	 * pi BLOCKS the tool when a `tool_call` handler throws, so a bug here must never
	 * stop legitimate work: any unexpected error means "allow".
	 */
	const guard = async (event: any, ctx: any) => {
		if (!enabled || event.toolName !== "read") return undefined;

		const raw = event.input?.path;
		if (typeof raw !== "string" || raw === "") return undefined;

		// If the caller provided offset or limit, they are already budgeting the read.
		if (typeof event.input?.limit === "number" || typeof event.input?.offset === "number") return undefined;

		// Every path the host may mean by `raw`. A host reads one of them; the guard refuses to guess which,
		// so one large, unignored, non-binary candidate is enough to block. Only the ones that exist can be read.
		const targets = possibleTargets(raw, ctx.cwd);
		const existing = targets.filter((t) => existsSync(t.path));
		if (existing.length === 0) return undefined;
		const paths = existing.map((t) => t.path);

		// A grant is judged against the whole request: its directory, every file this spelling can name, and the
		// spelling itself unless the grant approved one file (see `grantCovers`).
		if (granted.some((g) => grantCovers(g, raw, ctx.cwd, paths))) return undefined;

		// `ignore` is judged per candidate: ignoring `a.md` must not exempt a literal `@a.md`.
		const checked = existing.filter(
			(t) =>
				!matchesIgnore(t.spelling, config.ignore) &&
				!matchesIgnore(relative(ctx.cwd, t.path), config.ignore) &&
				!matchesIgnore(t.path, config.ignore),
		);
		if (checked.length === 0) return undefined;

		for (const target of checked) {
			let count: { lines: number; capped: boolean };
			try {
				if (await isBinary(target.path)) continue; // binary here; the other candidates are still checked
				count = await countLinesCapped(target.path, config.maxReadLines + COUNT_HEADROOM);
			} catch {
				continue; // unreadable here: fail open for this reading only
			}
			if (count.lines <= config.maxReadLines) continue;

			const size = count.capped ? `over ${count.lines} lines` : `${count.lines} lines`;
			blocked++;
			if (ctx.hasUI) ctx.ui.notify(`read-guard: blocked full read of ${raw} (${size})`, "warning");
			return {
				block: true as const,
				reason: blockReason(
					raw,
					size,
					config.maxReadLines,
					hasBulkRead(pi),
					target.spelling === raw ? undefined : target.path,
				),
			};
		}
		return undefined;
	};

	pi.on("tool_call", async (event, ctx) => {
		try {
			return await guard(event, ctx);
		} catch {
			return undefined;
		}
	});

	pi.registerCommand("read-guard", {
		description: "Status, on/off, or `allow <path>` for pi-read-guard",
		handler: async (args, ctx) => {
			// Split on ASCII spaces and tabs only: a path may contain a Unicode space (`a<U+00A0>b.txt`) that
			// `\s` would split on, and the block message hands the user exactly that spelling to re-type.
			const words = (args ?? "").replace(/^[ \t]+|[ \t]+$/g, "").split(/[ \t]+/).filter(Boolean);
			const [cmd, ...rest] = words;
			if (cmd === "off") enabled = false;
			else if (cmd === "on") enabled = true;
			else if (cmd === "allow" && rest.length > 0) {
				const p = rest.join(" ");
				const targets = possibleTargets(p, ctx.cwd);
				const existing = targets.filter((t) => existsSync(t.path));
				// Approve the files that exist now; a name that exists yet approves its readings, so a file created
				// later is allowed — but only for the spelling, since there was nothing to tell the readings apart.
				const approved = existing.length > 0 ? existing : targets;
				const paths = new Set(approved.map((t) => t.path));
				granted.push({
					raw: p,
					cwd: resolve(ctx.cwd),
					paths,
					scopedToRaw: existing.length > 1 || (existing.length === 0 && paths.size > 1),
				});
				const note =
					existing.length > 1
						? ` — ambiguous (${existing.length} files): only this spelling is allowed`
						: existing.length === 0
							? " — that path does not exist yet; it is allowed once it does"
							: "";
				ctx.ui.notify(`read-guard: full read of ${p} allowed for this session${note}`, "info");
				return;
			}
			ctx.ui.notify(
				`read-guard: ${enabled ? "on" : "off"} · maxReadLines=${config.maxReadLines} · blocked=${blocked}`,
				"info",
			);
		},
	});
}
