import { execFile, spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import * as zlib from 'zlib';

/**
 * The deterministic large-repository generator behind both automation entry points. Builds a git
 * history in memory as a `git fast-import` stream — a main line of N commits on `main`,
 * `feature-NNN` branches cut at deterministic intervals (merged back with probability mergeRate,
 * otherwise left open), v1.x.x tags, and (near HEAD, so a shallow page always reaches them) a
 * handful of dedicated commits that add and then modify a real binary file (`assets/archive.bin`)
 * and a real, decodable image (`assets/logo.png`, a solid-colour PNG built by hand — no external
 * asset). The same seed always produces the same ref names and commit counts (hashes may differ
 * across git versions and are never asserted).
 *
 * Two ways the history reaches a working repository:
 *   - `generate({ outDir, ... })` — the scripted path (scripts/automation/fixture.mjs, full-test):
 *     fast-import into a scratch repo, clone it bare as `<outDir>/fixture-remote.git`, clone a
 *     working `<outDir>/fixture` from it, and write the `.gg-fixture` marker.
 *   - `seedEmptyRepo(repo, ...)` — the in-process path (the "Run Automation Test" button): the
 *     active repository has NO commits at all, so it cannot hold real work in git terms — the
 *     history is fast-imported into a throwaway bare remote under the OS temp dir, fetched into
 *     the repository, `main` checked out, the `.gg-fixture` marker written, and the volatile seed
 *     state (stashes, untracked file, local-ahead branch) replayed. The marker's remote keeps the
 *     pristine history for the suite runner's between-phases reseed.
 *
 * `seedRepo(repoDir)` seeds a freshly-cloned (or freshly-generated) repository with the volatile
 * state the automation catalog expects: three stashes, one untracked file, and a local-ahead
 * branch one commit ahead of origin. Idempotent.
 */

/**
 * Where the fixture's submodule lives inside the repository: a tiny nested repository (see
 * `buildSubmoduleStream`) recorded as a gitlink on `main`'s last commit, so the repository offers
 * a SECOND known repository (the catalog's `anotherRepo` requirement — the Repos dropdown) without
 * any state outside the repository itself. The nested repository is rebuilt deterministically by
 * `ensureSubmodule` whenever it is missing, so a write action that cleans it away is undone by the
 * next reseed.
 */
export const FIXTURE_SUBMODULE_PATH = 'sub/fixture-sub';

/** The `.gitmodules` content recording the fixture's submodule (the URL is nominal — nothing ever
 * fetches it; the nested repository is materialised locally instead). */
const SUBMODULE_GITMODULES = '[submodule "fixture-sub"]\n\tpath = ' + FIXTURE_SUBMODULE_PATH + '\n\turl = ../fixture-sub.git\n';

/**
 * The fast-import stream of the fixture submodule: a handful of commits with fixed timestamps and
 * identities, so importing it anywhere yields byte-identical objects — the gitlink recorded in the
 * main history and the locally rebuilt nested repository always agree on the submodule's HEAD.
 */
function buildSubmoduleStream(): Buffer {
	const chunks: string[] = [];
	const identity = 'Fixture Sub <sub@fixture.dev>';
	let mark = 0;
	const data = (content: string) => 'data ' + Buffer.byteLength(content) + '\n' + content + '\n';
	const files = [
		['src/util.ts', '// fixture submodule util\nexport const answer = 42;\n'],
		['src/store.ts', '// fixture submodule store\nexport const store = [];\n'],
		['README.md', '# fixture-sub\n\nThe automation fixture\'s nested submodule repository.\n'],
		['src/util.ts', '// fixture submodule util\nexport const answer = 43; // bumped\n'],
		['src/report.ts', '// fixture submodule report\nexport const report = true;\n']
	];
	// The first commit adds src/util.ts and src/store.ts; each later commit its single entry.
	const filesOf = (i: number) => i === 0 ? [files[0], files[1]] : [files[i]];
	for (let i = 0; i < files.length; i++) {
		const blobs = filesOf(i).map(([filePath, content]) => {
			chunks.push('blob\nmark :' + (++mark) + '\n' + data(content));
			return { m: mark, filePath };
		});
		const t = 1609459200 + i * 600; // fixed: the same stream bytes every import
		chunks.push('commit refs/heads/main\nmark :' + (++mark) + '\n'
			+ 'author ' + identity + ' ' + t + ' +0000\n'
			+ 'committer ' + identity + ' ' + t + ' +0000\n'
			+ data('submodule commit ' + (i + 1) + ' of ' + files.length));
		if (i > 0) chunks.push('from :' + (mark - filesOf(i).length - 1) + '\n'); // the previous commit's mark
		for (const b of blobs) chunks.push('M 100644 :' + b.m + ' ' + b.filePath + '\n');
	}
	return Buffer.from(chunks.join(''), 'utf8');
}

/**
 * Materialise the fixture submodule as a working nested repository at `dir` (init + fast-import +
 * hard reset to check the files out). Returns the submodule HEAD hash — identical on every import,
 * so it is also the gitlink the main history records.
 */
async function importSubmodule(dir: string): Promise<string> {
	mkdirAll(dir);
	await git(['init', dir]);
	await fastImport(dir, buildSubmoduleStream());
	await git(['-C', dir, 'reset', '--hard']);
	const head = await git(['-C', dir, 'rev-parse', 'HEAD']);
	return head.stdout.trim();
}

/**
 * Make sure the fixture's submodule exists in a repository: the nested repository is rebuilt
 * deterministically when missing (a write action's clean may have removed it), and `.gitmodules`
 * is written when the history predates the submodule (an old fixture clone: the file stays
 * untracked there — `main` must keep matching `origin/main` exactly). Idempotent.
 */
export async function ensureSubmodule(repoDir: string): Promise<void> {
	const subDir = path.join(repoDir, FIXTURE_SUBMODULE_PATH);
	let present = false;
	try {
		present = fs.existsSync(path.join(subDir, '.git'));
	} catch (_) {
		// fall through to a rebuild attempt
	}
	if (!present) {
		// Partial leftovers of a failed clean — best effort: a Windows-held file must not abort
		// the rebuild, and importSubmodule fails loudly if the leftovers truly block it.
		try {
			await rmTree(subDir, 15000);
		} catch (_) {
			// undeletable leftovers; the import below decides whether they matter
		}
		await importSubmodule(subDir);
	}
	const modules = path.join(repoDir, '.gitmodules');
	let hasModules = false;
	try {
		hasModules = fs.existsSync(modules);
	} catch (_) {
		// fall through to a rewrite
	}
	if (!hasModules) fs.writeFileSync(modules, SUBMODULE_GITMODULES);
}

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 120000;
/* One identity/config for every git call: deterministic content, no global-config dependence. */
const GIT_BASE_ARGS = [
	'-c', 'core.autocrlf=false',
	'-c', 'init.defaultBranch=main',
	'-c', 'user.name=Fixture',
	'-c', 'user.email=fixture@fixture.dev'
];

/** The generation parameters; the in-process empty-repository path defaults to full-test's. */
export interface FixtureOptions {
	readonly commits: number;
	readonly branches: number;
	readonly tags: number;
	readonly mergeRate: number;
	readonly authors: number;
	readonly seed: number;
}

/** What the "Run Automation Test" button generates into an empty repository: 2000+ commits in total. */
export const EMPTY_REPO_FIXTURE_OPTIONS: Readonly<FixtureOptions> = {
	commits: 2000, branches: 50, tags: 40, mergeRate: 0.12, authors: 20, seed: 12345
};

/** mulberry32: a tiny seeded PRNG, so fixture content is reproducible per seed. */
function createRng(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6D2B79F5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const pad = (n: number, width: number): string => {
	const s = String(n);
	return s.length >= width ? s : '0'.repeat(width - s.length) + s;
};

/**
 * Clear the read-only attribute git puts on its object and pack files before a removal: on Windows
 * that attribute makes unlink/rmdir fail with EPERM (Node's rm does not clear it), so a plain
 * recursive delete of any freshly imported repository can abort the run. Files only — git never
 * marks directories read-only, and chmod'ing a directory to 0o666 would strip its x bit on POSIX.
 */
function clearReadOnlyFiles(target: string): void {
	if (process.platform !== 'win32') return;
	let stat: fs.Stats;
	try {
		stat = fs.lstatSync(target);
	} catch (_) {
		return; // nothing there to clear
	}
	if (stat.isDirectory()) {
		let names: string[] = [];
		try {
			names = fs.readdirSync(target);
		} catch (_) {
			return; // the removal below will surface any real problem
		}
		for (const name of names) clearReadOnlyFiles(path.join(target, name));
	} else {
		try {
			fs.chmodSync(target, 0o666);
		} catch (_) {
			// not fatal — deletion reports the real obstacle
		}
	}
}

/** Remove a directory tree across the Node versions this extension builds against (same feature-detect as suiteRunner's). */
function rmRecursive(target: string): void {
	clearReadOnlyFiles(target);
	const f = fs as unknown as {
		rmSync?: (p: string, o: { recursive: boolean; force: boolean }) => void;
		rmdirSync: (p: string, o?: { recursive?: boolean }) => void;
	};
	if (f.rmSync !== undefined) {
		f.rmSync(target, { recursive: true, force: true });
	} else {
		f.rmdirSync(target, { recursive: true });
	}
}

/** Pause between removal attempts, sized to outlast a short-lived scanner or git child's handle. */
const RM_ATTEMPT_INTERVAL_MS = 200;
/** Total budget for one directory-tree removal across every attempt (mirrors suiteRunner's). */
const RM_TREE_DEADLINE_MS = 120000;

/**
 * Remove a directory tree, waiting out transient Windows file locks within a bounded budget — the
 * same loop as suiteRunner's rmTreeAwaitingLocks, whose comment records why awaited fs.promises.rm
 * is avoided instead: on Node 20 its Windows retry path can stall far beyond the nominal budget
 * and, when it races a held file, never settle at all. Freshly imported trees hit exactly these
 * locks (an antivirus scanning the just-written pack files holds them for a moment), and a single
 * unmuted attempt turned into "Unable to run the automation test suite: EPERM" on the
 * `%TEMP%\gg-automation-sub-*` scratch. Each attempt is a complete synchronous removal; past the
 * deadline the last error propagates, so a stubborn lock fails loudly instead of hanging the run.
 */
async function rmTree(target: string, budgetMs: number): Promise<void> {
	const deadline = Date.now() + budgetMs;
	for (;;) {
		try {
			rmRecursive(target);
			return;
		} catch (error) {
			if ((error as { code?: string }).code === 'ENOENT') return; // the legacy rmdirSync path has no force
			if (Date.now() >= deadline) throw error;
		}
		await new Promise((resolve) => setTimeout(resolve, RM_ATTEMPT_INTERVAL_MS));
	}
}

/**
 * Best-effort removal for throwaway scratch trees (the temp-dir submodule scratch, a failed
 * generate's work dir): a leftover must never fail — or, on a failure path, mask the original
 * error of — the run that created it. mkdtemp scratch names are unique, so a survivor cannot
 * disturb the next run; the OS owns temp-dir hygiene.
 */
async function rmScratch(target: string): Promise<void> {
	try {
		await rmTree(target, 15000);
	} catch (_) {
		// left behind — harmless
	}
}

/** Remove a file if it exists (single files have a floor-safe API everywhere). */
function rmFile(target: string): void {
	try {
		fs.unlinkSync(target);
	} catch (_) {
		// already gone
	}
}

/** mkdir -p (the recursive option postdates the typings' floor; the runtime has had it for years). */
function mkdirAll(target: string): void {
	const f = fs as unknown as { mkdirSync: (p: string, o?: { recursive?: boolean }) => void };
	f.mkdirSync(target, { recursive: true });
}

/**
 * Transient lock contention, as git words it: the editor's background git probes (the view's
 * status refresh, VS Code's own git extension) hold `.git/index.lock` for milliseconds while a
 * fixture git child runs, and git does not wait — it fails. fast-import's collisions read
 * differently (pack and ref locks), so the signature covers git's whole lock-failure family.
 */
const GIT_LOCK_SIGNATURE = /index\.lock|could not write index|Another git process|cannot lock ref|Unable to create '[^']+\.lock'/i;
/** Retry schedule: ~6.8 s total, many multiples of a background probe's hold time. */
const GIT_LOCK_BACKOFF_MS = [200, 400, 600, 800, 1200, 1600, 2000];
/** A lock older than this outlived any live writer on a fixture repository — it is a leftover. */
const STALE_INDEX_LOCK_AGE_MS = 60000;

/** One git invocation exactly as spawned: the fixture's base args plus the caller's. */
function gitRaw(args: string[], options: { cwd?: string } = {}): Promise<{ stdout: string }> {
	return execFileAsync('git', [...GIT_BASE_ARGS, ...args], {
		timeout: GIT_TIMEOUT_MS,
		windowsHide: true,
		env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
		...options
	});
}

/** The error's full text: git's fatal lines land in stderr, and exec repeats them in message. */
function gitErrorText(error: unknown): string {
	if (!(error instanceof Error)) return String(error);
	const stderr = (error as { stderr?: unknown }).stderr;
	return error.message + (typeof stderr === 'string' ? '\n' + stderr : '');
}

/**
 * The `index.lock` path git refused to create, when the file is old enough that no live writer
 * holds it. A fixture git call that hits its timeout is killed mid-index-write and leaves the
 * lock behind — every later call in the run then fails on it, which is why git's own error tells
 * a human to remove the file by hand. A background probe's write holds the lock for
 * milliseconds, so a lock a minute old is a dead writer's, not a live one's.
 */
function staleIndexLockPath(error: unknown): string | null {
	const match = gitErrorText(error).match(/Unable to create '([^']+\.lock)'/i);
	if (match === null || !match[1].endsWith('index.lock')) return null;
	try {
		if (Date.now() - fs.statSync(match[1]).mtimeMs < STALE_INDEX_LOCK_AGE_MS) return null;
	} catch (_) {
		return null; // already gone — the retry loop's next attempt re-reads the real state
	}
	return match[1];
}

/**
 * Run one git step, retrying lock-contention failures with backoff; past the retries, a lock
 * that outlived the whole schedule is either a still-running writer (yield the real error) or a
 * timed-out child's leftover (remove it and take exactly one more swing). Every other failure
 * fails straight through — the retry must never paper over a real fixture bug.
 */
async function withLockRetry<T>(step: () => Promise<T>): Promise<T> {
	for (let attempt = 0; ; attempt++) {
		try {
			return await step();
		} catch (error) {
			if (!GIT_LOCK_SIGNATURE.test(gitErrorText(error))) throw error;
			if (attempt >= GIT_LOCK_BACKOFF_MS.length) {
				const stale = staleIndexLockPath(error);
				if (stale === null) throw error;
				rmFile(stale);
				return await step();
			}
			await new Promise((resolve) => setTimeout(resolve, GIT_LOCK_BACKOFF_MS[attempt]));
		}
	}
}

/**
 * One git call with the fixture's base config, resilient to the editor's concurrent git probes.
 * Exported for the whole automation layer: suiteRunner's reseed and pre/post-action git calls
 * run inside the live editor session too, and each of them used to be a separate unprotected
 * exec that one background index write could abort the run with.
 */
export async function git(args: string[], options: { cwd?: string } = {}): Promise<{ stdout: string }> {
	return withLockRetry(() => gitRaw(args, options));
}

/** Feed the whole stream to `git fast-import --quiet` in the given working directory. */
async function fastImport(cwd: string, stream: Buffer): Promise<void> {
	return withLockRetry(() => fastImportOnce(cwd, stream));
}

/** One fast-import attempt: the stream is deterministic, so a retried run is idempotent. */
function fastImportOnce(cwd: string, stream: Buffer): Promise<void> {
	return new Promise((resolve, reject) => {
		const child = spawn('git', [...GIT_BASE_ARGS, 'fast-import', '--quiet'], {
			cwd,
			windowsHide: true,
			env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }
		});
		const timer = setTimeout(() => {
			try { child.kill(); } catch (_) { }
			reject(new Error('git fast-import timed out after ' + GIT_TIMEOUT_MS + ' ms'));
		}, GIT_TIMEOUT_MS);
		let stderr = '';
		child.stderr.on('data', (chunk) => { stderr += chunk; });
		child.once('error', (err) => { clearTimeout(timer); reject(err); });
		child.once('close', (code) => {
			clearTimeout(timer);
			if (code === 0) resolve();
			else reject(new Error('git fast-import exited with code ' + code + ': ' + stderr.trim()));
		});
		child.stdin.once('error', reject);
		child.stdin.write(stream, (err: Error | null | undefined) => {
			if (err !== null && err !== undefined) reject(err);
			else child.stdin.end();
		});
	});
}

/** CRC-32 (IEEE 802.3), the checksum every PNG chunk trailer carries. */
let crc32Table: Uint32Array | undefined;
function crc32(buf: Buffer): number {
	let table = crc32Table;
	if (table === undefined) {
		table = crc32Table = new Uint32Array(256);
		for (let n = 0; n < 256; n++) {
			let c = n;
			for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
			table[n] = c >>> 0;
		}
	}
	let crc = 0xFFFFFFFF;
	for (let i = 0; i < buf.length; i++) crc = table[(crc ^ buf[i]) & 0xFF] ^ (crc >>> 8);
	return (crc ^ 0xFFFFFFFF) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
	const length = Buffer.alloc(4);
	length.writeUInt32BE(data.length, 0);
	const typeAndData = Buffer.concat([Buffer.from(type, 'ascii'), data]);
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32(typeAndData), 0);
	return Buffer.concat([length, typeAndData, crc]);
}

/**
 * A tiny, real, decodable solid-colour PNG (8-bit truecolour, no filtering) — no external asset
 * file, so the fixture generator stays self-contained, but the bytes are a genuine image a
 * viewer can decode, not a `.png`-named placeholder.
 */
function makeSolidPng(width: number, height: number, rgb: [number, number, number]): Buffer {
	const signature = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8; // bit depth
	ihdr[9] = 2; // colour type: truecolour (RGB)
	const raw = Buffer.alloc(height * (1 + width * 3));
	let p = 0;
	for (let y = 0; y < height; y++) {
		raw[p++] = 0; // filter type: none
		for (let x = 0; x < width; x++) { raw[p++] = rgb[0]; raw[p++] = rgb[1]; raw[p++] = rgb[2]; }
	}
	return Buffer.concat([signature, pngChunk('IHDR', ihdr), pngChunk('IDAT', zlib.deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))]);
}

/**
 * Deterministic pseudo-random binary content. The leading NUL guarantees git's own binary
 * heuristic classifies it as binary regardless of what random bytes follow.
 */
function makeBinaryBlob(rng: () => number, size: number): Buffer {
	const buf = Buffer.alloc(size);
	for (let i = 1; i < size; i++) buf[i] = Math.floor(rng() * 256);
	return buf;
}

interface FileEntry {
	readonly filePath: string;
	readonly content: string | Buffer;
	/** A gitlink (submodule) entry: the nested commit's hash, recorded with mode 160000 instead of a blob. */
	readonly gitlink?: string;
}

interface CommitRef {
	readonly mark: number;
	readonly ts: number;
	readonly authorIndex: number;
}

/**
 * Build the fast-import stream for the whole fixture. Mark numbering is sequential from 1;
 * blob/commit/tag records carry explicit marks; commits use `author`/`committer` lines with
 * timestamps starting 2020-01-01 and advancing 60-120 s per commit; file changes are inline
 * `M 100644 <path>` blocks fed from marked blobs. The final main-line commit records the fixture
 * submodule (see {@see FIXTURE_SUBMODULE_PATH}) as `.gitmodules` + a gitlink to `submoduleSha`.
 */
function buildFastImportStream(opts: FixtureOptions, submoduleSha: string): Buffer {
	const { commits, branches, tags, mergeRate, authors, seed } = opts;
	const rng = createRng(seed);
	const chunks: (string | Buffer)[] = [];
	let mark = 0;
	let timestamp = 1609459200; // 2020-01-01T00:00:00Z
	let seq = 0; // global commit counter, drives the author round-robin
	const modules = Math.min(100, Math.max(10, Math.round(commits / 200)));
	const filesPerModule = 5;

	const data = (content: string) => 'data ' + Buffer.byteLength(content) + '\n' + content + '\n';

	/** `content` is a UTF-8 string for ordinary source files, or a Buffer for binary/image ones. */
	const emitBlob = (content: string | Buffer) => {
		const m = ++mark;
		if (Buffer.isBuffer(content)) {
			chunks.push(Buffer.concat([Buffer.from('blob\nmark :' + m + '\ndata ' + content.length + '\n'), content, Buffer.from('\n')]));
		} else {
			chunks.push('blob\nmark :' + m + '\n' + data(content));
		}
		return m;
	};

	const identity = (n: number) => 'Fixture Author ' + pad(n, 2) + ' <author-' + pad(n, 2) + '@fixture>';

	const nextTimestamp = () => {
		const t = timestamp;
		timestamp += 60 + Math.floor(rng() * 61); // 60-120 s per commit
		return t;
	};

	const pickFiles = (): FileEntry[] => {
		const count = 1 + Math.floor(rng() * 3); // 1-3 files per commit
		const byPath = new Map<string, string>();
		for (let i = 0; i < count; i++) {
			const mod = Math.floor(rng() * modules);
			const file = Math.floor(rng() * filesPerModule);
			const filePath = 'src/module-' + pad(mod, 3) + '/file-' + pad(file, 2) + '.ts';
			if (byPath.has(filePath)) continue;
			const lines = ['// fixture: module ' + pad(mod, 3) + ' file ' + pad(file, 2)];
			const lineCount = 2 + Math.floor(rng() * 3);
			for (let l = 0; l < lineCount; l++) lines.push('// ' + Math.floor(rng() * 1e9).toString(36));
			lines.push('export const value_' + mod + '_' + file + ' = ' + Math.floor(rng() * 1000) + ';');
			byPath.set(filePath, lines.join('\n'));
		}
		return Array.from(byPath.entries()).map(([filePath, content]) => ({ filePath, content }));
	};

	const emitCommit = (ref: string, message: string, parents: number[], filesOverride?: FileEntry[]): CommitRef => {
		const files = filesOverride ?? pickFiles();
		const blobMarks = files.filter((f) => f.gitlink === undefined).map((f) => emitBlob(f.content));
		const m = ++mark;
		const authorIndex = seq % authors;
		seq++;
		const t = nextTimestamp();
		let rec = 'commit ' + ref + '\nmark :' + m + '\n'
			+ 'author ' + identity(authorIndex) + ' ' + t + ' +0000\n'
			+ 'committer ' + identity(authorIndex) + ' ' + t + ' +0000\n'
			+ data(message);
		// The FIRST parent must be a `from` line: fast-import treats a commit without one as a
		// ROOT when it opens a new ref, which silently detached every feature branch from main —
		// the branches then shared no history with it at all, and git correctly refused the
		// catalog's cross-branch operations ("refusing to merge unrelated histories"). With
		// `from` the branch really branches off; main's linear continuation is unchanged.
		if (parents.length > 0) rec += 'from :' + parents[0] + '\n';
		for (const p of parents.slice(1)) rec += 'merge :' + p + '\n';
		let blobIndex = 0;
		for (const f of files) {
			// A gitlink records the nested repository's commit hash directly (mode 160000): the
			// object need not exist in this repository — fast-import accepts a fully spelled hash.
			rec += f.gitlink !== undefined
				? 'M 160000 ' + f.gitlink + ' ' + f.filePath + '\n'
				: 'M 100644 :' + blobMarks[blobIndex++] + ' ' + f.filePath + '\n';
		}
		chunks.push(rec);
		return { mark: m, ts: t, authorIndex };
	};

	const emitTag = (name: string, target: CommitRef) => {
		if (rng() < 0.3 || tagIndex === tags - 1) { // ~30% annotated; the NEWEST tag always is, so the loaded first page always offers one near HEAD (menu-tag's View Details / Delete)
			chunks.push('tag ' + name + '\nfrom :' + target.mark + '\n'
				+ 'tagger ' + identity(target.authorIndex) + ' ' + target.ts + ' +0000\n'
				+ data('tag ' + name));
		} else { // lightweight, via reset
			chunks.push('reset refs/tags/' + name + '\nfrom :' + target.mark + '\n');
		}
	};

	// Branch cut points spread across the main line (deterministic, deduplicated).
	const cutPoints = new Set<number>();
	if (branches > 0 && commits > 1) {
		for (let b = 0; b < branches; b++) {
			const at = Math.floor(((b + 1) * commits) / (branches + 1));
			if (at > 0 && at < commits) cutPoints.add(at);
		}
	}

	let mainMark = 0;
	let pendingMergeMark = 0;
	let pendingBranchNum = -1;
	let branchCount = 0;
	let tagIndex = 0;
	const tagEvery = tags > 0 ? Math.max(1, Math.floor(commits / tags)) : 0;

	// A handful of dedicated main-line commits, each changing ONLY the named asset, placed near
	// HEAD (not spread across the whole history) so a shallow page of commits always reaches
	// them regardless of the fixture's total size: add the binary file, add the image, modify
	// the binary file, modify the image — in that order, oldest to newest. Skipped for very
	// small fixtures (below the automation catalog's smallest test cases) where there is no room.
	const BINARY_PATH = 'assets/archive.bin';
	const IMAGE_PATH = 'assets/logo.png';
	const specialAt = commits >= 25 ? {
		binaryAdd: commits - 20,
		imageAdd: commits - 15,
		binaryMod: commits - 10,
		imageMod: commits - 5
	} : null;

	for (let i = 0; i < commits; i++) {
		if (cutPoints.has(i) && mainMark !== 0) {
			const num = branchCount++;
			const ref = 'refs/heads/feature-' + pad(num, 3);
			const length = 5 + Math.floor(rng() * 46); // 5-50 commits on the branch
			let parent = mainMark;
			let tip = 0;
			for (let j = 0; j < length; j++) {
				tip = emitCommit(ref, 'commit ' + (j + 1) + ' on ' + ref.slice('refs/heads/'.length), [parent]).mark;
				parent = tip;
			}
			if (rng() < mergeRate) {
				pendingMergeMark = tip;
				pendingBranchNum = num;
			} // otherwise the branch stays open at its tip
		}

		const parents: number[] = [];
		if (mainMark !== 0) parents.push(mainMark);
		if (pendingMergeMark !== 0) parents.push(pendingMergeMark);

		let filesOverride: FileEntry[] | undefined, specialMessage: string | undefined;
		if (specialAt !== null && pendingMergeMark === 0) {
			if (i === specialAt.binaryAdd) { filesOverride = [{ filePath: BINARY_PATH, content: makeBinaryBlob(rng, 512) }]; specialMessage = 'add a binary asset'; }
			else if (i === specialAt.imageAdd) { filesOverride = [{ filePath: IMAGE_PATH, content: makeSolidPng(8, 8, [200, 60, 60]) }]; specialMessage = 'add an image asset'; }
			else if (i === specialAt.binaryMod) { filesOverride = [{ filePath: BINARY_PATH, content: makeBinaryBlob(rng, 640) }]; specialMessage = 'update the binary asset'; }
			else if (i === specialAt.imageMod) { filesOverride = [{ filePath: IMAGE_PATH, content: makeSolidPng(8, 8, [60, 120, 200]) }]; specialMessage = 'update the image asset'; }
		}

		const message = pendingMergeMark !== 0
			? 'Merge branch \'feature-' + pad(pendingBranchNum, 3) + '\''
			: specialMessage ?? ('commit ' + (i + 1) + ' on main');
		// The FINAL main-line commit records the fixture's submodule: `.gitmodules` as a regular
		// file and the nested repository's HEAD as a gitlink (mode 160000), so every checkout of
		// the history carries the submodule registration. Ordinary files ride along too, keeping
		// the stashes seedRepo creates well away from `.gitmodules`.
		const submoduleFiles: FileEntry[] = i === commits - 1
			? [{ filePath: '.gitmodules', content: SUBMODULE_GITMODULES }, { filePath: FIXTURE_SUBMODULE_PATH, content: '', gitlink: submoduleSha }]
			: [];
		const head = emitCommit('refs/heads/main', message, parents, filesOverride !== undefined ? filesOverride.concat(submoduleFiles) : pickFiles().concat(submoduleFiles));
		mainMark = head.mark;
		pendingMergeMark = 0;

		if (tagIndex < tags && tagEvery > 0 && i % tagEvery === 0) {
			emitTag('v1.' + tagIndex + '.0', head);
			tagIndex++;
		}
	}

	return Buffer.concat(chunks.map((c) => (Buffer.isBuffer(c) ? c : Buffer.from(c, 'utf8'))));
}

function validatedOptions(options: Partial<FixtureOptions>): FixtureOptions {
	const opts: FixtureOptions = { ...EMPTY_REPO_FIXTURE_OPTIONS, ...options };
	if (!Number.isInteger(opts.commits) || opts.commits < 1) throw new Error('commits must be a positive integer, got ' + opts.commits);
	for (const key of ['branches', 'tags', 'authors', 'seed'] as const) {
		if (!Number.isInteger(opts[key]) || opts[key] < 0) {
			throw new Error(key + ' must be a non-negative integer, got ' + opts[key]);
		}
	}
	if (typeof opts.mergeRate !== 'number' || opts.mergeRate < 0 || opts.mergeRate > 1) {
		throw new Error('mergeRate must be between 0 and 1');
	}
	return opts;
}

function writeFixtureMarker(repoDir: string, remote: string, opts: FixtureOptions): void {
	const marker = {
		remote,
		commits: opts.commits,
		branches: opts.branches,
		tags: opts.tags,
		mergeRate: opts.mergeRate,
		seed: opts.seed
	};
	fs.writeFileSync(path.join(repoDir, '.gg-fixture'), JSON.stringify(marker, null, 2) + '\n');
}

/**
 * Generate the fixture the scripted way: fast-import a fresh history into a scratch repo, clone
 * it bare as `<outDir>/fixture-remote.git`, clone a working `<outDir>/fixture` from the bare, and
 * write the `.gg-fixture` marker. If the fixture already exists and force is not set, prints the
 * existing path and returns without rebuilding.
 */
export async function generate(options: { outDir: string } & Partial<FixtureOptions> & { force?: boolean }): Promise<{ skipped: boolean; fixtureDir: string; remoteDir: string }> {
	if (typeof options.outDir !== 'string' || options.outDir === '') {
		throw new Error('generate requires { outDir: string }');
	}
	const opts = validatedOptions(options);
	const force = options.force === true;

	const outDir = path.resolve(options.outDir);
	const fixtureDir = path.join(outDir, 'fixture');
	const remoteDir = path.join(outDir, 'fixture-remote.git');
	if (fs.existsSync(fixtureDir) && !force) {
		return { skipped: true, fixtureDir, remoteDir };
	}

	mkdirAll(outDir);
	const workDir = fs.mkdtempSync(path.join(outDir, '.work-'));
	try {
		// The submodule's history first: its (deterministic) HEAD hash is the gitlink the main
		// stream records on the final main-line commit. The scratch copy lives inside workDir and
		// disappears with it — the working clone materialises its own copy (ensureSubmodule below).
		const submoduleSha = await importSubmodule(path.join(workDir, 'submodule-scratch'));
		await git(['init', workDir]);
		await fastImport(workDir, buildFastImportStream(opts, submoduleSha));

		// These may be held at re-generate time (the engine's warm handles memory-map the pack
		// files of a fixture a just-closed editor had open) — the same budget suiteRunner allows.
		await rmTree(remoteDir, RM_TREE_DEADLINE_MS);
		await rmTree(fixtureDir, RM_TREE_DEADLINE_MS);
		await git(['clone', '--bare', workDir, remoteDir]);
		await rmTree(workDir, RM_TREE_DEADLINE_MS);
		await git(['clone', remoteDir, fixtureDir]);
		await ensureSubmodule(fixtureDir);
	} catch (err) {
		await rmScratch(workDir);
		throw err;
	}

	writeFixtureMarker(fixtureDir, remoteDir, opts);
	return { skipped: false, fixtureDir, remoteDir };
}

/** How many commits exist across every ref of `repo` (-1 when git could not answer). */
export async function countRepoCommits(repo: string): Promise<number> {
	try {
		const { stdout } = await execFileAsync('git', ['-C', repo, 'rev-list', '--count', '--all'], {
			timeout: GIT_TIMEOUT_MS, windowsHide: true
		});
		const parsed = parseInt(stdout.trim(), 10);
		return Number.isNaN(parsed) ? -1 : parsed;
	} catch (_) {
		return -1;
	}
}

/**
 * Generate the fixture history INTO a repository that has no commits at all (the "Run Automation
 * Test" button's empty-repository path). The history is fast-imported into a throwaway bare
 * remote under the OS temp dir — the path recorded in the `.gg-fixture` marker, so the suite
 * runner's reseed can keep rebuilding the repository from it — then fetched into the repository
 * and `main` checked out, leaving exactly the branch layout the scripted generate() produces
 * (local `main`, `feature-NNN` only as `origin/feature-NNN`, `v1.x.x` tags). Refuses — loudly,
 * without touching anything — a repository that has any commit anywhere.
 */
export async function seedEmptyRepo(repo: string, options: Partial<FixtureOptions> = {}): Promise<{ remote: string }> {
	const commitsPresent = await countRepoCommits(repo);
	if (commitsPresent !== 0) {
		throw new Error(repo + ' is not an empty repository (' + (commitsPresent < 0 ? 'not a git repository' : commitsPresent + ' commits found') + ') — the in-place fixture is only generated into a repository with no commits');
	}
	const opts = validatedOptions(options);

	// The submodule's deterministic HEAD is the gitlink the generated history records; the scratch
	// import lives only long enough to compute it (the repository gets its own working copy below).
	const subScratch = fs.mkdtempSync(path.join(os.tmpdir(), 'gg-automation-sub-'));
	let submoduleSha: string;
	try {
		submoduleSha = await importSubmodule(subScratch);
	} finally {
		// Best effort on purpose: a transient lock on the fresh pack file here used to abort the
		// whole run (and, had importSubmodule failed, mask its real error with the cleanup's EPERM).
		await rmScratch(subScratch);
	}

	const remoteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gg-automation-remote-'));
	await git(['init', '--bare', remoteDir]);
	await fastImport(remoteDir, buildFastImportStream(opts, submoduleSha));

	// Wire the repository to the fresh remote (keeping the `origin` name the catalog expects) and
	// materialise the history: fetch creates origin/feature-NNN and the tags, the forced checkout
	// of origin/main gives the working tree and the local main branch. The submodule follows the
	// checkout as `.gitmodules` + gitlink — its nested repository is materialised in place.
	let originUrl: string;
	try {
		originUrl = (await git(['-C', repo, 'remote', 'get-url', 'origin'])).stdout.trim();
	} catch (_) {
		originUrl = '';
	}
	if (originUrl === '') await git(['-C', repo, 'remote', 'add', 'origin', remoteDir]);
	else await git(['-C', repo, 'remote', 'set-url', 'origin', remoteDir]);
	await git(['-C', repo, 'fetch', 'origin', '--prune', '--tags']);
	await git(['-C', repo, 'checkout', '-f', '-B', 'main', 'origin/main']);
	await ensureSubmodule(repo);

	writeFixtureMarker(repo, remoteDir, opts);
	await seedRepo(repo);
	return { remote: remoteDir };
}

/**
 * Seed a fixture repository with the volatile state the automation catalog expects: three
 * stashes, one untracked file, and a local-ahead branch one commit ahead of origin. Idempotent —
 * the repository is reset to origin/main, stashes are cleared and the seeded state recreated.
 */
export async function seedRepo(repoDir: string): Promise<void> {
	const rng = createRng(987654321);

	// The clone must be writable with NO global git identity: the extension's own write actions
	// (the Add Tag dialog's `git tag -a`, commits, ...) run plain git commands inside this
	// repository, and a machine without user.name/user.email configured (a CI runner) refuses
	// them with "Committer identity unknown". Local config is idempotent and survives every
	// reseed — nothing in the reset touches .git/config.
	await git(['-C', repoDir, 'config', 'user.name', 'Fixture']);
	await git(['-C', repoDir, 'config', 'user.email', 'fixture@fixture.dev']);

	await git(['-C', repoDir, 'stash', 'clear']);
	await git(['-C', repoDir, 'checkout', '-f', 'main']);
	await git(['-C', repoDir, 'reset', '--hard', 'origin/main']);
	const branches = await git(['-C', repoDir, 'branch', '--list', 'local-ahead']);
	if (branches.stdout.trim() !== '') {
		await git(['-C', repoDir, 'branch', '-D', 'local-ahead']);
	}
	rmFile(path.join(repoDir, 'untracked-fixture.txt'));

	const listed = await git(['-C', repoDir, 'ls-files']);
	const files = listed.stdout.split('\n').map((s) => s.trim()).filter((s) => s !== '');
	if (files.length === 0) throw new Error(repoDir + ' has no tracked files to stash');
	// Never a dotfile: the stash seed APPENDS content to the files it picks, and a pick of
	// `.gitmodules` (tracked and first in ls-files since the submodule landed) writes stash
	// markers INTO a git config file — one failed stash push later, every git invocation in the
	// suite dies on "bad config line". Plain source files are the stash substrate.
	const stashable = files.filter((f) => f.indexOf('.') !== 0);
	if (stashable.length < 3) throw new Error(repoDir + ' has too few non-dot tracked files to stash (needs 3, has ' + stashable.length + ')');
	const picks = [stashable[0], stashable[Math.floor(stashable.length / 3)], stashable[Math.floor((2 * stashable.length) / 3)]];

	for (let i = 0; i < 3; i++) {
		const file = picks[i];
		fs.appendFileSync(path.join(repoDir, file),
			'\n// fixture-stash-' + (i + 1) + '\n// ' + Math.floor(rng() * 1e9).toString(36) + '\n');
		await git(['-C', repoDir, 'stash', 'push', '-m', 'fixture-stash-' + (i + 1), '--', file]);
	}

	fs.writeFileSync(path.join(repoDir, 'untracked-fixture.txt'),
		'fixture untracked file\n// ' + Math.floor(rng() * 1e9).toString(36) + '\n');

	await git(['-C', repoDir, 'checkout', '-b', 'local-ahead']);
	fs.writeFileSync(path.join(repoDir, 'local-ahead-note.txt'),
		'local-ahead is one commit ahead of origin/main\n// ' + Math.floor(rng() * 1e9).toString(36) + '\n');
	await git(['-C', repoDir, 'add', 'local-ahead-note.txt']);
	await git(['-C', repoDir, 'commit', '-m', 'local-ahead fixture commit']);
	await git(['-C', repoDir, 'checkout', 'main']);

	// The submodule survives every reseed: rebuilt deterministically when a write action's clean
	// removed it, and `.gitmodules` restored for histories that predate it (untracked there, so
	// `main` keeps matching `origin/main` exactly).
	await ensureSubmodule(repoDir);
}
