/**
 * Loading the native addon, and the raw calls into it.
 *
 * Nothing above this file knows that the engine is a `.node` binary, that its payloads are JSON,
 * or that its errors arrive as strings with a prefix. That is the whole job here.
 */

import * as fs from 'fs';
import * as path from 'path';

import { GitBackendError, GitErrorKind } from './types';

/** The exports of `native/node/src/lib.rs`, as N-API presents them. */
interface NativeAddon {
	openRepository(path: string): Promise<string>;
	closeRepository(path: string): void;
	closeAllRepositories(): void;
	openRepositoryCount(): number;
	loadRepoInfo(path: string, optionsJson: string): Promise<string>;
	loadCommits(path: string, optionsJson: string): Promise<string>;
	loadRefs(path: string, optionsJson: string): Promise<string>;
	loadCommitDetails(path: string, hash: string): Promise<string>;
	loadLineCounts(path: string, from: string | null, to: string, pathsJson: string): Promise<string>;
	loadUncommittedDetails(path: string): Promise<string>;
	loadStashDetails(path: string, hash: string, stashJson: string): Promise<string>;
	compareCommits(path: string, from: string, to: string): Promise<string>;
	countUncommittedChanges(path: string, includeUntracked: boolean): Promise<number>;
	loadStashes(path: string): Promise<string>;
	loadConfig(path: string): Promise<string>;
	loadCommitFile(path: string, commitHash: string, file: string): Promise<string>;
	loadCommitFileDiff(path: string, commitHash: string, file: string): Promise<string>;
	loadCommitBodies(path: string, hashes: string[]): Promise<string>;
	loadCommitSubject(path: string, hash: string): Promise<string>;
	loadCommitSummaries(path: string, hashes: string[]): Promise<string>;
	searchHistory(path: string, query: string): Promise<string>;
	loadTagDetails(path: string, tagName: string): Promise<string>;
	remoteUrl(path: string, remote: string): Promise<string | null>;
	newPathOfRenamedFile(path: string, commitHash: string, oldFilePath: string): Promise<string | null>;
	submodules(path: string): Promise<string[]>;
	submoduleTree(path: string): Promise<string>;
	currentBranchUpstream(path: string): Promise<string | null>;
	countCommitsBefore(
		path: string,
		branches: string[] | null,
		hash: string,
		showRemoteBranches: boolean,
		includeReflogs: boolean
	): Promise<number>;
	repoRoot(path: string): Promise<string>;
	remoteNames(path: string): Promise<string[]>;
	authors(path: string): Promise<string>;
	authorStats(path: string): Promise<string>;
	activityHeatmap(path: string): Promise<string>;
	repoStatistics?(path: string): Promise<string>;
	loadReflog?(path: string, refName: string, limit: number): Promise<string>;
	listWorktrees?(path: string): Promise<string>;
	blobSize?(path: string, revision: string, filePath: string): Promise<number | null>;
	blobBytes?(path: string, revision: string, filePath: string): Promise<Buffer | null>;
	configList(path: string, local: boolean): Promise<string>;
	currentBranchName(path: string): Promise<string | null>;
	parseGerritMetas(path: string, remote: string, changes: number[], urlBase: string | null): Promise<string>;
	listChangeRefs(path: string, remote: string): Promise<string>;
	engineVersion(): string;
	/** The whole engine as one JSON call; see `native/core/src/dispatch.rs` for the method table. */
	request(repo: string, requestJson: string): Promise<string>;
}

/**
 * The prebuilt engines the extension can ship, keyed by `${platform}-${arch}` of the editor.
 */
const ENGINE_PLATFORMS: Readonly<Record<string, { directory: string; os: string; arch: string }>> = {
	'win32-x64': { directory: 'win32-x64-msvc', os: 'Windows', arch: 'x64' },
	'win32-arm64': { directory: 'win32-arm64-msvc', os: 'Windows', arch: 'ARM64' },
	'linux-x64': { directory: 'linux-x64-gnu', os: 'Linux', arch: 'x64' },
	'linux-arm64': { directory: 'linux-arm64-gnu', os: 'Linux', arch: 'ARM64' },
	'darwin-x64': { directory: 'darwin-x64', os: 'macOS', arch: 'x64' },
	'darwin-arm64': { directory: 'darwin-arm64', os: 'macOS', arch: 'ARM64' }
};

/** One row of the engine-platform table (diagnostics; see `enginePlatformTable`). */
export interface EnginePlatform {
	/** The `${platform}-${arch}` key of the editor this engine serves. */
	readonly key: string;
	/** The engine directory, matching what the CI matrix produces and what the VSIX ships. */
	readonly directory: string;
	/** Display name of the operating system. */
	readonly os: string;
	/** Display name of the architecture. */
	readonly arch: string;
	/** Shorthand display label (`os arch`). */
	readonly label: string;
	/** Is the binary actually present in this installation? */
	readonly present: boolean;
}

/**
 * Every platform a native engine exists for, with whether this installation actually contains the
 * binary — a diagnostics view of the package's contents. A missing binary is not an error: the
 * extension runs over the `git` CLI, and the Settings widget's backend section shows the split.
 */
export function enginePlatformTable(
	root: string = path.join(__dirname, '..', '..')
): ReadonlyArray<EnginePlatform> {
	return Object.keys(ENGINE_PLATFORMS).map((key) => {
		const platform = ENGINE_PLATFORMS[key];
		return {
			key,
			directory: platform.directory,
			os: platform.os,
			arch: platform.arch,
			label: `${platform.os} ${platform.arch}`,
			present: fs.existsSync(path.join(root, 'native', platform.directory, 'git-graph.node'))
		};
	});
}

/**
 * The directory name of the prebuilt binary for this platform, matching what the CI matrix
 * produces and what the VSIX ships.
 */
export function platformDirectory(
	platform: NodeJS.Platform = process.platform,
	arch: string = process.arch
): string {
	const key = `${platform}-${arch}`;
	const engine = ENGINE_PLATFORMS[key];
	if (engine === undefined) {
		throw new GitBackendError('Unsupported', `No native engine is built for ${key}`);
	}
	return engine.directory;
}

/** The `${platform}-${arch}` of the editor, the key the engine directories are listed by. */
export function platformKey(
	platform: NodeJS.Platform = process.platform,
	arch: string = process.arch
): string {
	return `${platform}-${arch}`;
}

/**
 * Is there a native engine binary for this editor — a platform a binary is built for, with the
 * binary actually present? An incomplete package (a known platform whose binary is missing, e.g.
 * a VSIX built without one of the six targets) is reported the same way as an unknown platform:
 * both simply run over the `git` CLI backend for everything.
 */
export function hasEngineForPlatform(root: string = path.join(__dirname, '..', '..')): boolean {
	try {
		platformDirectory();
	} catch {
		return false;
	}
	return candidatePaths(root).some((candidate) => fs.existsSync(candidate));
}

/** Where the addon might be: the shipped location first, then the local build outputs. */
function candidatePaths(root: string): string[] {
	const directory = platformDirectory();
	return [
		path.join(root, 'native', directory, 'git-graph.node'),
		path.join(root, 'target', 'release', libraryName()),
		path.join(root, 'target', 'debug', libraryName())
	];
}

function libraryName(): string {
	switch (process.platform) {
		case 'win32':
			return 'git_graph_node.dll';
		case 'darwin':
			return 'libgit_graph_node.dylib';
		default:
			return 'libgit_graph_node.so';
	}
}

const addonCache = new Map<string, NativeAddon>();
const loadFailureCache = new Map<string, Error>();

/**
 * Load the addon, or report why it could not be loaded.
 *
 * Results are cached per `root`: a missing binary will not start working on a retry, and the caller
 * (which falls back to the `git` CLI) would otherwise pay the filesystem probe on every request.
 * If one candidate fails to load (e.g. stale ABI or corrupt binary), try the remaining candidates.
 */
export function loadAddon(root: string = path.join(__dirname, '..', '..')): NativeAddon {
	const cacheKey = path.resolve(root);
	const cached = addonCache.get(cacheKey);
	if (cached !== undefined) return cached;
	const cachedFailure = loadFailureCache.get(cacheKey);
	if (cachedFailure !== undefined) throw cachedFailure;

	const candidates = candidatePaths(root);
	const errors: string[] = [];
	for (const candidate of candidates) {
		if (!fs.existsSync(candidate)) continue;
		try {
			// eslint-disable-next-line @typescript-eslint/no-var-requires
			const addon = require(candidate) as NativeAddon;
			addonCache.set(cacheKey, addon);
			return addon;
		} catch (error) {
			errors.push(`${candidate}: ${errorMessage(error)}`);
		}
	}

	const failure = errors.length > 0
		? new GitBackendError(
			'Unsupported',
			`The native engine could not be loaded:\n  ${errors.join('\n  ')}`
		)
		: new GitBackendError(
			'Unsupported',
			`No native engine was found for ${process.platform}-${process.arch}. Looked in:\n  ${candidates.join('\n  ')}`
		);
	loadFailureCache.set(cacheKey, failure);
	throw failure;
}

/** Is the native engine available at all? Used to decide which backend to build. */
export function isAddonAvailable(root?: string): boolean {
	try {
		loadAddon(root);
		return true;
	} catch {
		return false;
	}
}

/** Forget the cached addon. Only useful in tests. */
export function resetAddonCache(): void {
	addonCache.clear();
	loadFailureCache.clear();
}

/**
 * The engine prefixes its errors with the kind (`Git: ...`), so that the two sides can disagree
 * about everything else and still agree about whether a failure is worth falling back over.
 */
const ERROR_KINDS: ReadonlyArray<GitErrorKind> = [
	'NotARepository',
	'NotFound',
	'InvalidArgument',
	'Git',
	'Io',
	'Cancelled',
	'Unsupported'
];

export function toBackendError(error: unknown): GitBackendError {
	if (error instanceof GitBackendError) return error;

	const message = errorMessage(error);
	for (const kind of ERROR_KINDS) {
		const prefix = `${kind}: `;
		if (message.startsWith(prefix)) {
			return new GitBackendError(kind, message.slice(prefix.length));
		}
	}
	return new GitBackendError('Git', message);
}

function errorMessage(error: unknown): string {
	if (error instanceof Error) return error.message;
	return String(error);
}

/** Run an addon call, translating both its errors and its JSON response. */
export async function callJson<T>(work: () => Promise<string>): Promise<T> {
	let raw: string;
	try {
		raw = await work();
	} catch (error) {
		throw toBackendError(error);
	}
	try {
		return JSON.parse(raw) as T;
	} catch (error) {
		throw new GitBackendError('Git', `The engine returned a malformed response: ${errorMessage(error)}`);
	}
}

/** Run an addon call that returns a plain value rather than JSON. */
export async function call<T>(work: () => Promise<T>): Promise<T> {
	try {
		return await work();
	} catch (error) {
		throw toBackendError(error);
	}
}

/**
 * One engine request through the single dispatch seam (`request`), answered as parsed JSON —
 * with the in-band error (`{"error": "Kind: message"}`, the string a typed call throws) raised
 * as the same backend error. The extension's own reads go through the typed API above; this is
 * the one-call surface for tools and second hosts that want the whole engine without a binding
 * per method. The method table lives in `native/core/src/dispatch.rs`.
 */
export async function engineRequest<T = unknown>(
	repo: string,
	method: string,
	params?: object,
	root?: string
): Promise<T> {
	let raw: string;
	try {
		raw = await loadAddon(root).request(repo, JSON.stringify({ method, params }));
	} catch (error) {
		throw toBackendError(error);
	}
	let answer: unknown;
	try {
		answer = JSON.parse(raw);
	} catch (error) {
		throw new GitBackendError('Git', `The engine returned a malformed response: ${errorMessage(error)}`);
	}
	if (
		typeof answer === 'object' &&
		answer !== null &&
		!Array.isArray(answer) &&
		Object.keys(answer).length === 1 &&
		Object.prototype.hasOwnProperty.call(answer, 'error') &&
		typeof (answer as { error: unknown }).error === 'string'
	) {
		throw toBackendError((answer as { error: string }).error);
	}
	return answer as T;
}
