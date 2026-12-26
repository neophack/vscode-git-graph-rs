import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { AskpassManager } from './askpass/askpassManager';
import { GitBackend, GitBackendError, GitSignature as BackendGitSignature, NativeBackend, createBackend } from './backend';
import { GitSubmoduleMeta, parseGitmodulesMeta } from './backend/cliBackend';
import { isAddonAvailable } from './backend/addon';
import { getConfig } from './config';
import { GerritDataSource } from './gerrit';
import { t } from './i18n';
import { Logger } from './logger';
import { ActionedUser, CommitOrdering, ErrorInfo, ErrorInfoExtensionPrefix, GerritChangeState, GitActivityCell, GitAuthorStat, GitCommit, GitCommitDetails, GitCommitStash, GitConfigLocation, GitConflictPrediction, GitFileChange, GitLineCounts, GitOperationState, GitOperationType, GitPushBranchMode, GitReflogEntry, GitSubmoduleNode, GitWorktree, GitRepoConfig, GitRepoConfigBranches, GitResetMode, GitSignature, GitSignatureStatus, GitStash, GitTagDetails, LossWarning, MergeActionOn, RebaseActionOn, SquashMessageFormat, TagType } from './types';
import { GitExecutable, unableToFindGitMsg } from './utils/findGit';
import {
	GitVersionRequirement,
	UNCOMMITTED,
	abbrevCommit,
	constructIncompatibleGitVersionMessage,
	doesVersionMeetRequirement,
	isSafeRefName,
	isSafeStashSelector,
	isValidCommitHash,
} from './utils/git';
import { getPathFromUri, pathWithTrailingSlash, realpath } from './utils/paths';
import { AbortLike, detectTerminalShellKind, openGitTerminal, quoteForShell, resolveSpawnOutput } from './utils/childProcess';
import { showErrorMessage } from './utils/actions';
import { Disposable, toDisposable } from './utils/disposable';
import { GgEvent } from './utils/event';

const EOL_REGEX = /\r\n|\r|\n/g;
const INVALID_BRANCH_REGEXP = /^\(.* .*\)$/;
const DRIVE_LETTER_PATH_REGEX = /^[a-zA-Z]:\//;

const ALLOWED_OPERATION_TYPES: ReadonlyArray<string> = [GitOperationType.Merge, GitOperationType.Rebase, GitOperationType.CherryPick, GitOperationType.Revert];
const ALLOWED_PUSH_MODES: ReadonlyArray<string> = [GitPushBranchMode.Normal, GitPushBranchMode.Force, GitPushBranchMode.ForceWithLease];
const ALLOWED_RESET_MODES: ReadonlyArray<string> = [GitResetMode.Soft, GitResetMode.Mixed, GitResetMode.Hard];
const ALLOWED_CONFIG_KEYS: ReadonlyArray<string> = [GitConfigKey.DiffGuiTool, GitConfigKey.DiffTool, GitConfigKey.RemotePushDefault, GitConfigKey.UseConfigOnly, GitConfigKey.UserEmail, GitConfigKey.UserName];
const ALLOWED_CONFIG_LOCATIONS: ReadonlyArray<string> = [GitConfigLocation.Local, GitConfigLocation.Global];

function toErrorInfo(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export const enum GitConfigKey {
	DiffGuiTool = 'diff.guitool',
	DiffTool = 'diff.tool',
	RemotePushDefault = 'remote.pushdefault',
	UseConfigOnly = 'user.useConfigOnly',
	UserEmail = 'user.email',
	UserName = 'user.name'
}

/**
 * Interfaces Git Graph with the Git executable to provide all Git integrations.
 */
export class DataSource extends Disposable {
	private readonly logger: Logger;
	private readonly askpassManager: AskpassManager;
	/** The engine-backed reader: the Rust engine when available, the `git` CLI otherwise. */
	private backend!: GitBackend;
	/** The Rust engine on its own, when its binary loaded: it serves the Gerrit meta parsing. */
	private gerritEngine: NativeBackend | null = null;
	private gitExecutable!: GitExecutable | null;
	/** Cache of Git config data per repository, to avoid repeated Git spawns on every view load. */
	private readonly configCache = new Map<string, { remotesSignature: string, promise: Promise<GitRepoConfigData> }>();
	/** Cache of resolved `.git` directory per repository, avoiding spawning `git rev-parse --git-dir` on every load. */
	private readonly gitDirCache = new Map<string, string>();
	/** The Gerrit integration (change ref fetching + NoteDb meta parsing), run over this DataSource's Git runner. */
	public readonly gerrit: GerritDataSource = new GerritDataSource(this);

	/**
	 * Check that values received from an untrusted source (the webview) are safe to be passed to
	 * git, i.e. they cannot be misinterpreted as git options (argument injection).
	 * @param checks Tuples of [argument name, value, kind] to validate. Values that are null or
	 * undefined are skipped.
	 * @returns An error message if any value is unsafe, otherwise null.
	 */
	private static checkUnsafeGitArgs(...checks: [string, string | null | undefined, 'hash' | 'ref' | 'stash' | 'url'][]): ErrorInfo {
		for (const [name, value, kind] of checks) {
			if (value === null || value === undefined) continue;
			let valid: boolean;
			if (kind === 'hash') {
				valid = isValidCommitHash(value);
			} else if (kind === 'stash') {
				valid = isSafeStashSelector(value);
			} else if (kind === 'url') {
				// URLs (including the "" placeholder used when no URL is set) can't be validated as
				// strictly as a ref name, but a leading '-' would still let the value be misinterpreted
				// as a git option instead of a positional argument
				valid = value[0] !== '-';
			} else {
				valid = isSafeRefName(value);
			}
			if (!valid) {
				const key = kind === 'hash' ? 'invalidCommitHash' : (kind === 'stash' ? 'invalidStashSelector' : (kind === 'url' ? 'invalidUrl' : 'invalidRefName'));
				return t(key as 'invalidCommitHash', name);
			}
		}
		return null;
	}

	/**
	 * Creates the Git Graph Data Source.
	 * @param gitExecutable The Git executable available to Git Graph at startup.
	 * @param onDidChangeGitExecutable The Event emitting the Git executable for Git Graph to use.
	 * @param logger The Git Graph Logger instance.
	 */
	constructor(gitExecutable: GitExecutable | null, onDidChangeConfiguration: GgEvent<vscode.ConfigurationChangeEvent>, onDidChangeGitExecutable: GgEvent<GitExecutable | null>, logger: Logger) {
		super();
		this.logger = logger;
		this.setGitExecutable(gitExecutable);
		this.rebuildBackend(gitExecutable);

		this.askpassManager = new AskpassManager(logger);

		this.registerDisposables(
			onDidChangeConfiguration((event) => {
				if (
					event.affectsConfiguration('git-graph-rs.date.type') ||
					event.affectsConfiguration('git-graph-rs.repository.commits.showSignatureStatus') ||
					event.affectsConfiguration('git-graph-rs.repository.useMailmap')
				) {
					this.generateGitCommandFormats();
				}
			}),
			onDidChangeGitExecutable((gitExecutable) => {
				this.setGitExecutable(gitExecutable);
				this.rebuildBackend(gitExecutable);
			}),
			this.askpassManager,
			toDisposable(() => {
				this.backend.closeAllRepositories();
				this.configCache.clear();
				this.gitDirCache.clear();
			})
		);
	}

	/**
	 * Check if the Git executable is unknown.
	 * @returns TRUE => Git executable is unknown, FALSE => Git executable is known.
	 */
	public isGitExecutableUnknown() {
		return this.gitExecutable === null;
	}

	/**
	 * Set the Git executable used by the DataSource.
	 * @param gitExecutable The Git executable.
	 */
	private setGitExecutable(gitExecutable: GitExecutable | null) {
		this.gitExecutable = gitExecutable;
		this.generateGitCommandFormats();
	}

	/**
	 * (Re)build the backend for the current Git situation: the engine with CLI fallback when both
	 * exist, the engine alone when no Git executable was found (the read path is fully
	 * engine-served, so the view works on a machine without Git at all), the CLI alone otherwise.
	 */
	private rebuildBackend(gitExecutable: GitExecutable | null) {
		this.backend = createBackend({
			gitPath: gitExecutable !== null ? gitExecutable.path : null,
			onFallback: (method, error) => {
				this.logger.log('The Rust engine could not answer ' + method + ' (' + error.message + '); falling back to the git CLI.');
			}
		});
		// A separate handle onto the engine (the addon load is memoised, so this costs nothing): the
		// Gerrit meta parsing is asked of the Rust engine directly, whatever the read backend is.
		try {
			this.gerritEngine = isAddonAvailable() ? new NativeBackend() : null;
		} catch {
			this.gerritEngine = null;
		}
		this.logger.log('Using the ' + this.backend.name + ' backend.');
	}

	/**
	 * Generate the format strings used by various Git commands.
	 */
	private generateGitCommandFormats() {
		// Only the subject is fetched for the commit list: full bodies dominate the git log output
		// size on large repositories (and with it the parse and IPC cost). Bodies are fetched on
		// demand via getCommitBodies (e.g. when "Show Commit Body Inline" is enabled).

	}


	/**
	 * Open a repository handle in the Git backend (the Rust engine keeps the pack indexes and the
	 * object cache resident, which is where its speed comes from). Fire-and-forget: a failure only
	 * means the backend falls back to the `git` CLI for this repository.
	 * @param repo The path of the repository.
	 */
	public openRepository(repo: string) {
		this.backend.openRepository(repo).catch((error) => {
			this.logger.log('The Git backend could not open the repository ' + repo + ': ' + (error instanceof Error ? error.message : String(error)));
		});
	}

	/**
	 * Close the repository handle in the Git backend, and drop the repository's cached Git config
	 * data. Every engine call caches a handle for the path it is given (that residency is where the
	 * engine's speed comes from), so a repository that leaves the workspace must be closed here or
	 * its pack indexes and caches stay resident until the editor does.
	 * @param repo The path of the repository.
	 */
	public closeRepository(repo: string) {
		this.backend.closeRepository(repo);
		this.invalidateConfigCache(repo);
		this.gitDirCache.delete(repo);
	}

	/* Get Data Methods - Core */

	/**
	 * Get the high-level information of a repository.
	 * @param repo The path of the repository.
	 * @param showRemoteBranches Are remote branches shown.
	 * @param showStashes Are stashes shown.
	 * @param hideRemotes An array of hidden remotes.
	 * @returns The repositories information.
	 */
	public async trackRemoteTags(repo: string): Promise<void> {
		try {
			const remotes = await this.getRemotes(repo);
			let modified = false;
			// Run sequentially: concurrent `git config --add` calls race on `.git/config.lock`.
			for (const remote of remotes) {
				const fetchConfigs = await this._spawnGit(['config', '--get-all', 'remote.' + remote + '.fetch'], repo, stdout => stdout, true);
				if (!fetchConfigs.includes('refs/remotes/' + remote + '/tags/*')) {
					await this._spawnGit(['config', '--add', 'remote.' + remote + '.fetch', '+refs/tags/*:refs/remotes/' + remote + '/tags/*'], repo, () => {}, true);
					modified = true;
				}
			}
			if (modified) {
				this.closeRepository(repo);
			}
		} catch (e) {}
	}

	public searchHistory(repo: string, query: string): Promise<{hash: string, author: string, date: number, message: string}[]> {
		return this.backend.searchHistory(repo, query).then((matches) => matches.map((match) => ({
			hash: match.hash,
			author: match.author,
			date: match.date,
			message: match.message
		})));
	}

	public getRepoInfo(repo: string, showRemoteBranches: boolean, showStashes: boolean, hideRemotes: ReadonlyArray<string>, deferRemoteRefs: boolean = false): Promise<GitRepoInfo> {
		return this.backend.getRepoInfo(repo, {
			showRemoteBranches: showRemoteBranches && !deferRemoteRefs,
			showRemoteHeads: getConfig().showRemoteHeads,
			hideRemotes: hideRemotes,
			hideBranches: getConfig().hideBranches,
			showChangeRefs: false,
			showStashes: showStashes
		}).then((info) => <GitRepoInfo>{
			branches: info.branches,
			head: info.head,
			remotes: info.remotes,
			stashes: info.stashes,
			tags: info.tags,
			error: info.error
		}, (error) => <GitRepoInfo>{ branches: [], head: null, remotes: [], stashes: [], tags: [], error: toErrorInfo(error) });
	}

	/**
	 * Get a signature of everything at ref level that can change the commit graph: the resolved
	 * hash of HEAD, and the names AND hashes of every branch, tag, remote-tracking ref and stash.
	 * The name-only lists `getRepoInfo` returns cannot express a new commit landing on an existing
	 * branch (no name appears or disappears), so a change poller comparing those never notices one
	 * - reading the actual ref hashes is what makes a commit visible to the poll.
	 * @param repo The path of the repository.
	 * @returns The signature, or NULL when the repository is momentarily unreadable (a change made
	 *          while it was unreadable is still picked up by the next successful read).
	 */
	public getRepoChangeSignature(repo: string): Promise<string | null> {
		return Promise.all([
			this.backend.getRefs(repo, { showRemoteBranches: true }),
			this.backend.getStashes(repo)
		]).then(([refs, stashes]) => JSON.stringify([refs.head, refs.heads, refs.tags, refs.remotes, stashes]), () => null);
	}

	/**
	 * Resolve a repository's `.git` directory without spawning `git rev-parse --git-dir` on the
	 * common paths (standard `.git` directory, linked worktree/submodule `.git` file with
	 * `gitdir:`, or bare repository). Cached per repository and verified to exist on reuse.
	 */
	private async resolveGitDir(repo: string): Promise<string | null> {
		const cached = this.gitDirCache.get(repo);
		if (cached !== undefined && fs.existsSync(cached)) {
			return cached;
		}
		const dotGit = path.join(repo, '.git');
		try {
			const stat = await statPath(dotGit);
			if (stat.isDirectory()) {
				this.gitDirCache.set(repo, dotGit);
				return dotGit;
			}
			if (stat.isFile()) {
				const content = await readTextFile(dotGit);
				const match = content.match(/^gitdir:\s*(.+)$/m);
				if (match !== null) {
					const target = match[1].trim();
					const resolved = path.isAbsolute(target) ? target : path.resolve(repo, target);
					if (fs.existsSync(resolved)) {
						this.gitDirCache.set(repo, resolved);
						return resolved;
					}
				}
			}
		} catch (_) {
			// Fall through to bare-repo check / git CLI fallback.
		}
		if (fs.existsSync(path.join(repo, 'HEAD')) && fs.existsSync(path.join(repo, 'objects'))) {
			this.gitDirCache.set(repo, repo);
			return repo;
		}
		try {
			const gitDirOutput = await this.gitOutput(['rev-parse', '--git-dir'], repo, (stdout) => stdout.trim());
			const gitDir = path.isAbsolute(gitDirOutput) ? gitDirOutput : path.join(repo, gitDirOutput);
			this.gitDirCache.set(repo, gitDir);
			return gitDir;
		} catch (_) {
			return null;
		}
	}

	/**
	 * Detect whether a merge, rebase, cherry-pick or revert is currently in progress, and (if so)
	 * which files are still unresolved. Rides along with `getRepoInfo` so the conflict banner is
	 * refreshed on every view load and after every action, without a separate poll. Never rejects:
	 * any failure to read the repository's state resolves to "no operation in progress", since a
	 * transient failure here must not break the repository info load it rides along with.
	 * @param repo The path of the repository.
	 * @returns The current Git operation state.
	 */
	public async getOperationState(repo: string): Promise<GitOperationState> {
		const none: GitOperationState = { type: null, conflictedFiles: [], progress: null };
		try {
			const gitDir = await this.resolveGitDir(repo);
			if (gitDir === null) return none;
			let type: GitOperationType | null = null;
			let progress: { step: number, total: number } | null = null;

			if (fs.existsSync(path.join(gitDir, 'rebase-merge'))) {
				type = GitOperationType.Rebase;
				progress = readRebaseProgress(path.join(gitDir, 'rebase-merge', 'msgnum'), path.join(gitDir, 'rebase-merge', 'end'));
			} else if (fs.existsSync(path.join(gitDir, 'rebase-apply'))) {
				// `rebase-apply` is shared by the rebase's apply backend and `git am`; only am
				// writes the `applying` marker inside it. The banner type stays "rebase" (the
				// type set has no am member), and continue/abortOperation resolve the marker to
				// run the right subcommand — see isAmInProgress.
				type = GitOperationType.Rebase;
				progress = readRebaseProgress(path.join(gitDir, 'rebase-apply', 'next'), path.join(gitDir, 'rebase-apply', 'last'));
			} else if (fs.existsSync(path.join(gitDir, 'CHERRY_PICK_HEAD'))) {
				type = GitOperationType.CherryPick;
			} else if (fs.existsSync(path.join(gitDir, 'REVERT_HEAD'))) {
				type = GitOperationType.Revert;
			} else if (fs.existsSync(path.join(gitDir, 'MERGE_HEAD'))) {
				type = GitOperationType.Merge;
			}

			if (type === null) return none;

			// core.quotePath=false: without it git octal-quotes non-ASCII conflicted paths
			// (`"\346\226\207..."`), and the banner would show (and click through to) mangled names.
			const conflictedFiles = await this.gitOutput(['-c', 'core.quotePath=false', 'diff', '--name-only', '--diff-filter=U'], repo, (stdout) => stdout.split(EOL_REGEX).filter((line) => line !== ''))
				.catch(() => [] as string[]);

			return { type, conflictedFiles, progress };
		} catch (_) {
			return none;
		}
	}

	/**
	 * Continue an in-progress merge, rebase, cherry-pick or revert.
	 *
	 * `core.editor=true` runs the shell no-op as the editor: a continue whose stopped commit
	 * wants a message edit must not open an interactive editor inside the headless extension
	 * host — that hangs it. Git reuses the existing message as-is. GIT_EDITOR is neutralised
	 * per-run too: it OUTRANKS core.editor in Git's editor resolution, so a user's exported
	 * editor (VISUAL/EDITOR already lose to core.editor) would otherwise still open.
	 * @param repo The path of the repository.
	 * @param type The type of operation to continue.
	 * @returns The ErrorInfo from the executed command.
	 */
	public async continueOperation(repo: string, type: GitOperationType) {
		if (!ALLOWED_OPERATION_TYPES.includes(type)) return 'Invalid operation type.';
		// `git am` shares `rebase-apply` with the rebase's apply backend but takes its own
		// subcommand: `rebase --continue` neither resumes nor cleans up an in-progress am.
		const resolvedType = type === GitOperationType.Rebase && await this.isAmInProgress(repo) ? 'am' : type;
		return this.runGitCommand(['-c', 'core.editor=true', resolvedType, '--continue'], repo, { GIT_EDITOR: 'true' });
	}

	/**
	 * Whether a `git am` (patch application) rather than a rebase is in progress. Both state
	 * directories are `rebase-apply`, but only `git am` writes the `applying` marker inside it
	 * (the apply-backend rebase writes `rebasing` instead), and the am must be continued/aborted
	 * with `git am`, not `git rebase`.
	 */
	private async isAmInProgress(repo: string): Promise<boolean> {
		try {
			const gitDir = await this.resolveGitDir(repo);
			return gitDir !== null && fs.existsSync(path.join(gitDir, 'rebase-apply', 'applying'));
		} catch (_) {
			return false;
		}
	}

	/**
	 * Abort an in-progress merge, rebase, cherry-pick or revert.
	 * @param repo The path of the repository.
	 * @param type The type of operation to abort.
	 * @returns The ErrorInfo from the executed command.
	 */
	public async abortOperation(repo: string, type: GitOperationType) {
		if (!ALLOWED_OPERATION_TYPES.includes(type)) return 'Invalid operation type.';
		// See continueOperation: an in-progress am takes `git am --abort`, not `git rebase --abort`.
		const resolvedType = type === GitOperationType.Rebase && await this.isAmInProgress(repo) ? 'am' : type;
		return this.runGitCommand([resolvedType, '--abort'], repo);
	}

	/**
	 * Skip the current conflicted commit in an in-progress rebase, am, cherry-pick or revert.
	 * @param repo The path of the repository.
	 * @param type The type of operation to skip.
	 * @returns The ErrorInfo from the executed command.
	 */
	public async skipOperation(repo: string, type: GitOperationType) {
		if (!ALLOWED_OPERATION_TYPES.includes(type)) return 'Invalid operation type.';
		if (type === GitOperationType.Merge) {
			return 'Skip is not supported for merge operations.';
		}
		const resolvedType = type === GitOperationType.Rebase && await this.isAmInProgress(repo) ? 'am' : type;
		return this.runGitCommand(['-c', 'core.editor=true', resolvedType, '--skip'], repo, { GIT_EDITOR: 'true' });
	}

	/**
	 * Predict whether merging `theirs` into `ours` would conflict, via a single
	 * `git merge-tree --write-tree` probe (no working-tree side effects, so it is safe to run
	 * ahead of the merge/rebase confirmation dialog). Requires Git 2.40+; on an older Git this
	 * resolves to "no prediction available" (`conflicted: false, files: []`) rather than an error,
	 * since the prediction is advisory and a stale/incompatible Git must not block the action.
	 * @param repo The path of the repository.
	 * @param ours The tip the operation would apply onto.
	 * @param theirs The object being merged/rebased in.
	 * @returns The predicted conflict, or NULL if the prediction could not be made.
	 */
	public predictConflicts(repo: string, ours: string, theirs: string): Promise<GitConflictPrediction | null> {
		if (this.gitExecutable === null || !doesVersionMeetRequirement(this.gitExecutable.version, GitVersionRequirement.MergeTreeConflictPrediction)) {
			return Promise.resolve(null);
		}
		const unsafeArgs = DataSource.checkUnsafeGitArgs(['ours', ours, 'ref'], ['theirs', theirs, 'ref']);
		if (unsafeArgs !== null) return Promise.resolve(null);

		// core.quotePath=false so conflicted paths with non-ASCII names survive the porcelain
		// parse below unquoted (git's default octal-quotes them into `\346\226\207...` blobs).
		return this.gitOutput(['-c', 'core.quotePath=false', 'merge-tree', '--write-tree', ours, theirs], repo, () => {
			// Exit code 0 (no rejection) means a clean merge: no conflicted paths.
			return <GitConflictPrediction>{ conflicted: false, files: [] };
		}).catch((errorMessage: string) => {
			// A real (non-transient) conflict exits non-zero with output made of several sections
			// (the merged tree OID, the conflicted file info, then free-text informational
			// messages), separated by blank lines whose exact position isn't worth depending on -
			// every line is instead matched against the fixed porcelain index-entry shape of a
			// conflicted file info line, `<mode> <oid> <stage>\t<path>` (stage 1/2/3 =
			// base/ours/theirs - the same path can appear up to three times, once per stage), which
			// a free-text informational message cannot accidentally match.
			const files = new Set<string>();
			for (const line of errorMessage.split(EOL_REGEX)) {
				const match = line.match(/^[0-7]{6} [0-9a-f]+ [1-3]\t(.+)$/);
				if (match !== null) files.add(match[1]);
			}
			return files.size > 0 ? <GitConflictPrediction>{ conflicted: true, files: [...files] } : null;
		});
	}

	/**
	 * Get a page of the reflog of a reference (defaulting to `HEAD`), newest first, with dangling
	 * (unreachable-from-any-branch) commits flagged.
	 * @param repo The path of the repository.
	 * @param ref The reference whose reflog is read (e.g. `HEAD`, or a branch name).
	 * @param limit The maximum number of entries to return.
	 * @returns The reflog page (empty with an error message if it could not be read).
	 */
	public async getReflog(repo: string, ref: string, limit: number): Promise<GitReflogData> {
		const unsafeArgs = DataSource.checkUnsafeGitArgs(['ref', ref, 'ref']);
		if (unsafeArgs !== null) return { entries: [], moreAvailable: false, error: unsafeArgs };

		if (this.gerritEngine !== null && this.backend.name !== 'git-cli') {
			try {
				const page = await this.gerritEngine.getReflog(repo, ref, limit);
				return {
					entries: page.entries.map((entry) => ({ ...entry })),
					moreAvailable: page.moreAvailable,
					error: null
				};
			} catch (_) {
				// Fall through to the git CLI for non-ref revisions or engine-unsupported layouts.
			}
		}

		let lines: string[];
		try {
			// %gd is the reflog selector, but under --date=unix it switches from the index form
			// (ref@{N}) to the date form (ref@{<unix time>}) - the index is instead rebuilt below
			// from each entry's position in this (newest-first) page, and the unix time is read out
			// of the same field instead of needing a second, separately-formatted column for it.
			lines = await this.gitOutput(
				['reflog', 'show', ref, '--format=%H\x1f%h\x1f%gd\x1f%gs', '--date=unix', '-n', String(limit + 1), '--'],
				repo,
				(stdout) => stdout.split(EOL_REGEX).filter((line) => line !== '')
			);
		} catch (errorMessage) {
			return { entries: [], moreAvailable: false, error: <string>errorMessage };
		}

		const moreAvailable = lines.length > limit;
		if (moreAvailable) lines = lines.slice(0, limit);

		const parsed = lines.map((line) => {
			const parts = line.split('\x1f');
			const dateMatch = parts.length === 4 ? parts[2].match(/@\{(\d+)\}$/) : null;
			return parts.length === 4 && dateMatch !== null
				? { hash: parts[0], abbrevHash: parts[1], date: parseInt(dateMatch[1], 10), message: parts[3] }
				: null;
		}).filter((entry): entry is { hash: string, abbrevHash: string, date: number, message: string } => entry !== null);

		const uniqueHashes = [...new Set(parsed.map((entry) => entry.hash))];
		const dangling = new Set<string>();
		if (uniqueHashes.length > 0) {
			try {
				const batchCheckOutput = await this.gitOutputWithInput(['cat-file', '--batch-check'], repo, uniqueHashes.join('\n') + '\n', (stdout) => stdout);
				for (const line of batchCheckOutput.split(EOL_REGEX)) {
					const match = line.match(/^([0-9a-f]+)\s+missing\b/);
					if (match !== null) dangling.add(match[1]);
				}
			} catch (_) {
				// Leave every entry non-dangling rather than fail the whole reflog over a
				// best-effort annotation.
			}
		}

		return {
			entries: parsed.map((entry, index) => (<GitReflogEntry>{
				hash: entry.hash,
				abbrevHash: entry.abbrevHash,
				selector: ref + '@{' + index + '}',
				date: entry.date,
				message: entry.message,
				dangling: dangling.has(entry.hash)
			})),
			moreAvailable: moreAvailable,
			error: null
		};
	}

	/**
	 * Get the worktrees of a repository.
	 * @param repo The path of the repository.
	 * @returns The worktrees, in the order Git reports them (the first is always the repository's
	 * own working directory).
	 */
	public async getWorktrees(repo: string): Promise<GitWorktree[]> {
		if (this.gerritEngine !== null && this.backend.name !== 'git-cli') {
			try {
				const nativeWorktrees = await this.gerritEngine.getWorktrees(repo);
				return nativeWorktrees.map((w) => ({ ...w }));
			} catch (_) {
				// Fall through to `git worktree list --porcelain`.
			}
		}
		let lines: string[];
		try {
			lines = await this.gitOutput(['worktree', 'list', '--porcelain'], repo, (stdout) => stdout.split(EOL_REGEX));
		} catch (_) {
			return [];
		}

		const worktrees: GitWorktree[] = [];
		let current: { path: string, hash: string, branch: string | null, detached: boolean, locked: boolean, prunable: boolean } | null = null;
		const flush = () => {
			if (current !== null) {
				worktrees.push({ ...current, isMain: worktrees.length === 0 });
			}
		};
		for (const line of lines) {
			if (line.startsWith('worktree ')) {
				flush();
				current = { path: line.substring(9), hash: '', branch: null, detached: false, locked: false, prunable: false };
			} else if (current === null) {
				continue;
			} else if (line.startsWith('HEAD ')) {
				current.hash = line.substring(5);
			} else if (line.startsWith('branch ')) {
				const ref = line.substring(7);
				current.branch = ref.startsWith('refs/heads/') ? ref.substring(11) : ref;
			} else if (line === 'detached') {
				current.detached = true;
			} else if (line === 'locked' || line.startsWith('locked ')) {
				current.locked = true;
			} else if (line === 'prunable' || line.startsWith('prunable ')) {
				current.prunable = true;
			}
		}
		flush();
		return worktrees;
	}

	/**
	 * Add a worktree.
	 * @param repo The path of the repository.
	 * @param path The path the worktree should be created at.
	 * @param branch An existing branch to check out in the worktree, or NULL to use `newBranch` instead.
	 * @param newBranch A new branch name to create (starting at `branch`, or HEAD if `branch` is NULL), or NULL to check out `branch` as-is.
	 * @returns The ErrorInfo from the executed command.
	 */
	public addWorktree(repo: string, path: string, branch: string | null, newBranch: string | null, detach: boolean = false) {
		const unsafeArgs = DataSource.checkUnsafeGitArgs(['path', path, 'url'], ['branch', branch, 'ref'], ['newBranch', newBranch, 'ref']);
		if (unsafeArgs !== null) return Promise.resolve(unsafeArgs);

		const args = ['worktree', 'add'];
		if (detach) args.push('--detach');
		else if (newBranch !== null) args.push('-b', newBranch);
		args.push(path);
		if (branch !== null) args.push(branch);
		return this.runGitCommand(args, repo);
	}

	/**
	 * Lock a linked worktree to prevent pruning or accidental removal.
	 */
	public lockWorktree(repo: string, worktreePath: string, reason: string | null) {
		const unsafeArgs = DataSource.checkUnsafeGitArgs(['path', worktreePath, 'url']);
		if (unsafeArgs !== null) return Promise.resolve(unsafeArgs);

		const args = ['worktree', 'lock'];
		if (reason !== null && reason.trim() !== '') args.push('--reason', reason.trim());
		args.push(worktreePath);
		return this.runGitCommand(args, repo);
	}

	/**
	 * Unlock a previously locked linked worktree.
	 */
	public unlockWorktree(repo: string, worktreePath: string) {
		const unsafeArgs = DataSource.checkUnsafeGitArgs(['path', worktreePath, 'url']);
		if (unsafeArgs !== null) return Promise.resolve(unsafeArgs);

		return this.runGitCommand(['worktree', 'unlock', worktreePath], repo);
	}

	/**
	 * Remove a worktree.
	 * @param repo The path of the repository.
	 * @param path The path of the worktree to remove.
	 * @param force Is `--force` enabled (needed when the worktree has uncommitted changes, or is locked).
	 * @returns The ErrorInfo from the executed command.
	 */
	public removeWorktree(repo: string, path: string, force: boolean) {
		const unsafeArgs = DataSource.checkUnsafeGitArgs(['path', path, 'url']);
		if (unsafeArgs !== null) return Promise.resolve(unsafeArgs);

		const args = ['worktree', 'remove'];
		if (force) args.push('--force');
		args.push(path);
		return this.runGitCommand(args, repo);
	}

	/**
	 * Prune worktree administrative files for worktrees that no longer exist on disk.
	 * @param repo The path of the repository.
	 * @returns The ErrorInfo from the executed command.
	 */
	public pruneWorktrees(repo: string) {
		return this.runGitCommand(['worktree', 'prune'], repo);
	}

	/**
	 * Initialise and update all submodules recursively.
	 */
	public updateSubmodules(repo: string) {
		return this.runSubmoduleCommand(['submodule', 'update', '--init', '--recursive'], repo);
	}

	/**
	 * Build the recursive submodule tree of a repository, supporting nested submodules
	 * (submodules that themselves contain submodules).
	 */
	public async getSubmoduleTree(repo: string): Promise<{ submodules: GitSubmoduleNode[], error: ErrorInfo }> {
		try {
			return { submodules: await this.backend.getSubmoduleTree(repo) as unknown as GitSubmoduleNode[], error: null };
		} catch (error) {
			return { submodules: [], error: error instanceof Error ? error.message : String(error) };
		}
	}

	/** The submodules the repository's `.gitmodules` declares, keyed by the path each declares. */
	private async readGitmodulesMeta(repoDir: string): Promise<Map<string, GitSubmoduleMeta>> {
		const result = new Map<string, GitSubmoduleMeta>();
		if (!fs.existsSync(path.join(repoDir, '.gitmodules'))) return result;

		try {
			return parseGitmodulesMeta(await this.gitOutput(['config', '--file', '.gitmodules', '--list'], repoDir, (stdout) => stdout));
		} catch (_) {
			return result;
		}
	}

	/**
	 * Run a submodule command that registers or unregisters submodules in the repository's Git
	 * config, and drop the engine's warm handle of `repo` once it has succeeded.
	 *
	 * Whether a submodule counts as initialised is read from that config (`submodule.<name>.url`,
	 * which `git submodule init` writes), and the engine's warm handle reads a repository's
	 * config once at open time — without this drop the dialog's refresh after the command would
	 * keep showing the state from before it.
	 */
	private async runSubmoduleCommand(args: string[], repo: string): Promise<ErrorInfo> {
		const error = await this.runGitCommand(args, repo);
		if (error === null) this.closeRepository(repo);
		return error;
	}

	/**
	 * Update one or all submodules in `targetRepo`.
	 */
	public updateSubmodule(targetRepo: string, submodulePath: string | null, init: boolean, recursive: boolean, remote: boolean) {
		const unsafeArgs = DataSource.checkUnsafeGitArgs(['submodulePath', submodulePath, 'url']);
		if (unsafeArgs !== null) return Promise.resolve(unsafeArgs);

		const args = ['submodule', 'update'];
		if (init) args.push('--init');
		if (recursive) args.push('--recursive');
		if (remote) args.push('--remote');
		if (submodulePath !== null && submodulePath.trim() !== '') args.push('--', submodulePath.trim());
		return this.runSubmoduleCommand(args, targetRepo);
	}

	/**
	 * Sync URL configuration of one or all submodules in `targetRepo`.
	 */
	public syncSubmodule(targetRepo: string, submodulePath: string | null, recursive: boolean) {
		const unsafeArgs = DataSource.checkUnsafeGitArgs(['submodulePath', submodulePath, 'url']);
		if (unsafeArgs !== null) return Promise.resolve(unsafeArgs);

		const args = ['submodule', 'sync'];
		if (recursive) args.push('--recursive');
		if (submodulePath !== null && submodulePath.trim() !== '') args.push('--', submodulePath.trim());
		return this.runSubmoduleCommand(args, targetRepo);
	}

	/**
	 * Add a new submodule under `targetRepo`.
	 */
	public addSubmodule(targetRepo: string, url: string, submodulePath: string, branch: string | null) {
		const trimmedUrl = url.trim(), trimmedPath = submodulePath.trim(), trimmedBranch = branch !== null && branch.trim() !== '' ? branch.trim() : null;
		const unsafeArgs = DataSource.checkUnsafeGitArgs(['url', trimmedUrl, 'url'], ['path', trimmedPath, 'url'], ['branch', trimmedBranch, 'ref']);
		if (unsafeArgs !== null) return Promise.resolve(unsafeArgs);

		const args = ['submodule', 'add'];
		if (trimmedBranch !== null) args.push('-b', trimmedBranch);
		args.push('--', trimmedUrl, trimmedPath);
		return this.runSubmoduleCommand(args, targetRepo);
	}

	/**
	 * Deinitialise a submodule in `targetRepo`.
	 */
	public deinitSubmodule(targetRepo: string, submodulePath: string, force: boolean) {
		const unsafeArgs = DataSource.checkUnsafeGitArgs(['submodulePath', submodulePath, 'url']);
		if (unsafeArgs !== null) return Promise.resolve(unsafeArgs);

		const args = ['submodule', 'deinit'];
		if (force) args.push('-f');
		args.push('--', submodulePath);
		return this.runSubmoduleCommand(args, targetRepo);
	}

	/**
	 * Completely remove a submodule from `targetRepo` (deinit + git rm + clean `.git/modules/<name>`).
	 */
	public async removeSubmodule(targetRepo: string, submodulePath: string, force: boolean): Promise<ErrorInfo> {
		const unsafeArgs = DataSource.checkUnsafeGitArgs(['submodulePath', submodulePath, 'url']);
		if (unsafeArgs !== null) return unsafeArgs;

		const metaByPath = await this.readGitmodulesMeta(targetRepo);
		const moduleName = metaByPath.get(submodulePath)?.name ?? submodulePath;

		const deinitErr = await this.deinitSubmodule(targetRepo, submodulePath, force);
		if (deinitErr !== null) return deinitErr;

		const rmArgs = ['rm'];
		if (force) rmArgs.push('-f');
		rmArgs.push('--', submodulePath);
		const rmErr = await this.runGitCommand(rmArgs, targetRepo);
		if (rmErr !== null) return rmErr;

		// Clean up the cached gitdir under `<git-dir>/modules/<name>` so re-adding at the same path works cleanly.
		try {
			const gitDir = await this.resolveGitDir(targetRepo);
			if (gitDir !== null) {
				const modulesRoot = path.resolve(gitDir, 'modules');
				for (const candidate of new Set([moduleName, submodulePath])) {
					const target = path.resolve(modulesRoot, candidate);
					if (target.startsWith(modulesRoot + path.sep) && fs.existsSync(target)) {
						this.closeRepository(path.resolve(targetRepo, submodulePath));
						fs.rmSync(target, { recursive: true, force: true });
					}
				}
			}
		} catch (_) {
			// Best-effort cleanup of `.git/modules`: the submodule itself is already removed from index and `.gitmodules`.
		}
		return null;
	}

	/**
	 * Get the number of commits by each author, across all branches.
	 *
	 * Served by the Rust engine when available (it scales with repository size much better than
	 * spawning `git shortlog` — this and `getActivityHeatmap` are the only two of the newer
	 * read methods that actually walk full history, so they're the only two worth the engine
	 * path; see GAPS.md for the others, which stay CLI-only because they're bounded by something
	 * other than commit count).
	 * @param repo The path of the repository.
	 * @returns The author statistics (empty if they could not be read).
	 */
	public getAuthorStatistics(repo: string): Promise<GitAuthorStat[]> {
		return this.backend.getAuthorStatistics(repo).then((stats) => [...stats], () => []);
	}

	/**
	 * Get the commit activity heatmap of a repository, binned by the author's local weekday and
	 * hour (i.e. `%aI`'s own UTC offset, not the machine running Git Graph's timezone).
	 *
	 * Served by the Rust engine when available; see the note on `getAuthorStatistics`.
	 * @param repo The path of the repository.
	 * @returns The non-zero cells of the heatmap (empty if it could not be read).
	 */
	public getActivityHeatmap(repo: string): Promise<GitActivityCell[]> {
		return this.backend.getActivityHeatmap(repo).then((cells) => [...cells], () => []);
	}

	/**
	 * Compute both Statistics view series (author table + activity heatmap) in a single history
	 * walk when served by the native engine.
	 */
	public getRepoStatistics(repo: string): Promise<{ authors: GitAuthorStat[], activity: GitActivityCell[] }> {
		return this.backend.getRepoStatistics(repo).then(
			(stats) => ({ authors: [...stats.authors], activity: [...stats.activity] }),
			() => ({ authors: [], activity: [] })
		);
	}

	/**
	 * Get the commits in a repository.
	 */
	public getCommits(repo: string, branches: ReadonlyArray<string> | null, authors: ReadonlyArray<string> | null, maxCommits: number, showTags: boolean, showRemoteBranches: boolean, includeCommitsMentionedByReflogs: boolean, onlyFollowFirstParent: boolean, commitOrdering: CommitOrdering, remotes: ReadonlyArray<string>, hideRemotes: ReadonlyArray<string>, _stashes: ReadonlyArray<GitStash>, gerritRefs: ReadonlyArray<string> | null = null, gerritShowChangeRefs: boolean = false, filterPath: string | null = null, deferUncommittedChanges: boolean = false, deferRemoteRefs: boolean = false, showStashes?: boolean): Promise<GitCommitData> {
		const config = getConfig();
		// Branch names are received from the webview and passed to git log as bare arguments, so
		// drop any that could be misinterpreted as git options (argument injection). Custom Branch
		// Glob Patterns are the one legitimate exception: they are always of the form `--glob=<pattern>`
		// (see Config.customBranchGlobPatterns), a single argv token that git can't reinterpret as a
		// different option, so they're allowed through even though they start with `-`.
		const refs = branches === null ? null : branches.filter((branch) => isSafeRefName(branch) || isValidCommitHash(branch) || branch.startsWith('--glob='));
		const safeCommitOrdering = commitOrdering === CommitOrdering.AuthorDate || commitOrdering === CommitOrdering.Topological
			? commitOrdering
			: CommitOrdering.Date;
		return this.backend.getCommits(repo, {
			branches: refs !== null ? refs : undefined,
			authors: authors,
			maxCommits: maxCommits,
			showTags: showTags,
			showRemoteBranches: showRemoteBranches,
			showRemoteHeads: config.showRemoteHeads,
			includeCommitsMentionedByReflogs: includeCommitsMentionedByReflogs,
			onlyFollowFirstParent: onlyFollowFirstParent,
			commitOrdering: safeCommitOrdering,
			remotes: remotes,
			hideRemotes: hideRemotes,
			hideBranches: config.hideBranches,
			gerritRefs: gerritRefs,
			gerritShowChangeRefs: gerritShowChangeRefs,
			// The filter arrives as one comma-separated string (see Config.commitPathFilter): it is
			// split here so that filtering by several files asks about several paths, rather than
			// about one literal "path/one,path/two" that matches nothing. Paths containing commas
			// are not supported by this filter syntax.
			filterPaths: filterPath !== null ? filterPath.split(',').filter((path) => path !== '') : undefined,
			deferUncommittedChanges: deferUncommittedChanges,
			deferRemoteRefs: deferRemoteRefs,
			showUncommittedChanges: config.showUncommittedChanges,
			showUntrackedFiles: config.showUntrackedFiles,
			showCommitsOnlyReferencedByTags: config.showCommitsOnlyReferencedByTags,
			showStashes: showStashes !== undefined ? showStashes : config.showStashes,
			useMailmap: config.useMailmap
		}).then((data) => data as unknown as GitCommitData, (error) => <GitCommitData>{ commits: [], head: null, tags: [], moreCommitsAvailable: false, error: toErrorInfo(error) });
	}

	/**
	 * Parse the NoteDb meta histories of Gerrit changes with the Rust engine: one native call over
	 * the warm repository handle, instead of the one `git log` process per change that the Git
	 * runner pool of the Gerrit integration spawns otherwise.
	 * @param repo The path of the repository.
	 * @param remote The remote the changes were fetched from.
	 * @param changes The change numbers to parse.
	 * @param urlBase The base URL of the Gerrit instance (or NULL: the states get no URL).
	 * @returns The states keyed by change number (NULL entries when a meta ref is missing), or NULL
	 *          when no engine is available or it failed — the caller then runs its Git CLI fallback.
	 */
	public parseGerritMetas(repo: string, remote: string, changes: ReadonlyArray<number>, urlBase: string | null): Promise<Map<number, GerritChangeState | null> | null> {
		if (this.gerritEngine === null) return Promise.resolve(null);
		return this.gerritEngine.parseGerritMetas(repo, remote, changes, urlBase).then((states) => {
			const parsed = new Map<number, GerritChangeState | null>();
			states.forEach((state, index) => parsed.set(changes[index], state));
			return parsed;
		}, () => null); // any engine failure (including a version-skewed binary without the export) degrades to the Git CLI path
	}

	/**
	 * Resolve the local Gerrit change refs of a repository (`refs/remotes/<remote>/changes/**`) with
	 * the Rust engine: one native scan of the ref store over the warm repository handle, instead of
	 * the `git for-each-ref` child process (whose startup dominates its runtime, especially on
	 * Windows) the Gerrit integration spawns otherwise.
	 * @param repo The path of the repository.
	 * @param remote The remote the changes were fetched from.
	 * @returns The refs as refname → hash pairs, or NULL when no engine is available or it failed —
	 *          the caller then runs its Git CLI fallback.
	 */
	public listChangeRefHashes(repo: string, remote: string): Promise<Map<string, string> | null> {
		if (this.gerritEngine === null) return Promise.resolve(null);
		return this.gerritEngine.listChangeRefs(repo, remote).then((refs) => {
			const hashes = new Map<string, string>();
			for (const [ref, hash] of refs) hashes.set(ref, hash);
			return hashes;
		}, () => null); // any engine failure (including a version-skewed binary without the export) degrades to the Git CLI path
	}

	/**
	 * Get various Git config variables for a repository that are consumed by the Git Graph View.
	 * The result is cached per repository (and invalidated when the set of remotes changes, the
	 * repository's `.git/config` is modified, or `invalidateConfigCache` is called), because it
	 * requires several Git spawns that would otherwise be repeated on every view load.
	 * @param repo The path of the repository.
	 * @param remotes An array of known remotes.
	 * @returns The config data.
	 */
	public getConfig(repo: string, remotes: ReadonlyArray<string>): Promise<GitRepoConfigData> {
		const remotesSignature = remotes.join('\n');
		const cached = this.configCache.get(repo);
		if (cached !== undefined && cached.remotesSignature === remotesSignature) {
			return cached.promise;
		}
		const promise = this.loadConfig(repo).then((data) => {
			if (data.error !== null) {
				// Don't cache error results (they may be transient): allow the next call to retry
				if (this.configCache.get(repo)?.promise === promise) this.configCache.delete(repo);
			}
			return data;
		});
		this.configCache.set(repo, { remotesSignature: remotesSignature, promise: promise });
		return promise;
	}

	/**
	 * Invalidate the cached refs of a repository. The ref reads are served by the Git backend
	 * (which caches repository state itself), so this is now a no-op kept for its callers.
	 * @param repo The path of the repository (unused).
	 */
	public invalidateRefCache(_repo: string | null) {
		/* The backend owns the ref cache. */
	}

	/**
	 * Invalidate the cached Git config data for a repository (e.g. because its `.git/config` file
	 * was modified), so that the next `getConfig` call reloads it from Git.
	 * @param repo The path of the repository (or NULL to clear the cache of all repositories).
	 */
	public invalidateConfigCache(repo: string | null) {
		if (repo === null) {
			this.configCache.clear();
		} else {
			this.configCache.delete(repo);
		}
	}

	/**
	 * Get the user identity of the global Git configuration (user.name/user.email). The Author
	 * Identities feature matches it against the configured authors to resolve the global author.
	 * @param repo The path of a repository (used as the working directory of the Git invocation).
	 * @returns The globally configured name and email (NULL => the key is not set globally).
	 */
	public getGlobalUserDetails(repo: string): Promise<{ name: string | null, email: string | null }> {
		return this.backend.getConfigList(repo, 'global').then((configs) => ({
			name: configs[GitConfigKey.UserName] ?? null,
			email: configs[GitConfigKey.UserEmail] ?? null
		}));
	}

	private loadConfig(repo: string): Promise<GitRepoConfigData> {
		// The engine (or, failing it, the `git` CLI backend) provides the remotes with their URLs,
		// the push default and the diff tools; the branch and user configuration and the author
		// list still come from the CLI, whose output shape the settings widget expects.
		return Promise.all([
			this.backend.getConfig(repo),
			this.getConfigList(repo, GitConfigLocation.Local),
			this.getConfigList(repo, GitConfigLocation.Global),
			this.getAuthorList(repo)
		]).then((results) => {
			const snapshot = results[0], localConfigs = results[1], globalConfigs = results[2], authors = results[3];

			const branches: GitRepoConfigBranches = Object.create(null);
			Object.keys(localConfigs).forEach((key) => {
				if (key.startsWith('branch.')) {
					if (key.endsWith('.remote')) {
						const branchName = key.substring(7, key.length - 7);
						branches[branchName] = {
							pushRemote: typeof branches[branchName] !== 'undefined' ? branches[branchName].pushRemote : null,
							remote: localConfigs[key]
						};
					} else if (key.endsWith('.pushremote')) {
						const branchName = key.substring(7, key.length - 11);
						branches[branchName] = {
							pushRemote: localConfigs[key],
							remote: typeof branches[branchName] !== 'undefined' ? branches[branchName].remote : null
						};
					}
				}
			});
			return {
				config: {
					branches: branches,
					authors: authors,
					diffTool: snapshot.diffTool,
					guiDiffTool: snapshot.diffGuiTool,
					pushDefault: snapshot.pushDefault,
					remotes: snapshot.remotes.map((remote) => ({
						name: remote.name,
						url: remote.url,
						pushUrl: remote.pushUrl
					})),
					user: {
						name: {
							local: getConfigValue(localConfigs, GitConfigKey.UserName),
							global: getConfigValue(globalConfigs, GitConfigKey.UserName)
						},
						email: {
							local: getConfigValue(localConfigs, GitConfigKey.UserEmail),
							global: getConfigValue(globalConfigs, GitConfigKey.UserEmail)
						}
					}
				},
				error: null
			};
		}).catch((error) => {
			return { config: null, error: toErrorInfo(error) };
		});
	}

	private getAuthorList(repo: string): Promise<ActionedUser[]> {
		// The backend aggregates `git shortlog` exactly as this DataSource always parsed it
		// (per-name de-duplication keeping the most-prolific spelling, sorted by name).
		return this.backend.getAuthors(repo).then((authors) => authors.map((author) => ({
			name: author.name,
			email: author.email
		})), () => []);
	}
	/* Get Data Methods - Commit Details View */

	/**
	 * Get the commit details for the Commit Details View.
	 * @param repo The path of the repository.
	 * @param commitHash The hash of the commit open in the Commit Details View.
	 * @param hasParents Does the commit have parents
	 * @returns The commit details.
	 */
	public getCommitDetails(repo: string, commitHash: string, _hasParents: boolean): Promise<GitCommitDetailsData> {
		const unsafeArgs = DataSource.checkUnsafeGitArgs(['commitHash', commitHash, 'hash']);
		if (unsafeArgs !== null) return Promise.resolve({ commitDetails: null, error: unsafeArgs });
		return this.backend.getCommitDetails(repo, commitHash).then(async (details) => ({
			commitDetails: await this.verifyCommitSignature(repo, details as unknown as GitCommitDetails),
			error: null
		}), (error) => ({
			commitDetails: null,
			error: toErrorInfo(error)
		}));
	}

	/**
	 * Get the stash details for the Commit Details View.
	 * @param repo The path of the repository.
	 * @param commitHash The hash of the stash commit open in the Commit Details View.
	 * @param stash The stash.
	 * @returns The stash details.
	 */
	public getStashDetails(repo: string, commitHash: string, stash: GitCommitStash): Promise<GitCommitDetailsData> {
		const unsafeArgs = DataSource.checkUnsafeGitArgs(
			['commitHash', commitHash, 'hash'],
			['baseHash', stash?.baseHash, 'hash'],
			['untrackedFilesHash', stash?.untrackedFilesHash, 'hash']
		);
		if (unsafeArgs !== null) return Promise.resolve({ commitDetails: null, error: unsafeArgs });
		return this.backend.getStashDetails(repo, commitHash, { selector: stash.selector, baseHash: stash.baseHash, untrackedFilesHash: stash.untrackedFilesHash }).then(async (details) => {
			// A signed stash (`git stash push -S`) reports "Cannot be checked" from the engine:
			// verify it through the CLI exactly like getCommitDetails does, instead of showing
			// the placeholder status forever.
			return { commitDetails: await this.verifyCommitSignature(repo, details as unknown as GitCommitDetails), error: null };
		}, (error) => {
			return { commitDetails: null, error: toErrorInfo(error) };
		});
	}

	/**
	 * Get the uncommitted details for the Commit Details View.
	 * @param repo The path of the repository.
	 * @returns The uncommitted details.
	 */
	public getUncommittedDetails(repo: string): Promise<GitCommitDetailsData> {
		return this.backend.getUncommittedDetails(repo).then((details) => {
			return { commitDetails: details as unknown as GitCommitDetails, error: null };
		}, (error) => {
			return { commitDetails: null, error: toErrorInfo(error) };
		});
	}

	/**
	 * Get the comparison details for the Commit Comparison View.
	 * @param repo The path of the repository.
	 * @param fromHash The commit hash the comparison is from.
	 * @param toHash The commit hash the comparison is to.
	 * @returns The comparison details.
	 */
	public getCommitComparison(repo: string, fromHash: string, toHash: string): Promise<GitCommitComparisonData> {
		const unsafeArgs = DataSource.checkUnsafeGitArgs(
			['fromHash', fromHash === UNCOMMITTED ? null : fromHash, 'hash'],
			['toHash', toHash === UNCOMMITTED ? null : toHash, 'hash']
		);
		if (unsafeArgs !== null) return Promise.resolve({ fileChanges: [], error: unsafeArgs });
		return this.backend.compareCommits(repo, fromHash, toHash === UNCOMMITTED ? '' : toHash).then((fileChanges) => {
			return { fileChanges: fileChanges as unknown as GitFileChange[], error: null };
		}, (error) => {
			return { fileChanges: [], error: toErrorInfo(error) };
		});
	}

	/**
	 * Get the +/- line counts of specific files of the open Commit Details / Commit Comparison view.
	 *
	 * The details themselves arrive without counts (each one costs two blob reads, which dominates
	 * the load of a many-file commit); the view settles them progressively through this method —
	 * the visible files first, then the rest in the background.
	 * @param repo The path of the repository.
	 * @param from The diff's left side, or null to diff `to` against its first parent (a plain commit).
	 * @param to The diff's right side.
	 * @param paths The paths to count, keyed by the file's new path.
	 * @returns The counts, keyed by path; a binary file reports null counts.
	 */
	public getCommitFileCounts(repo: string, from: string | null, to: string, paths: ReadonlyArray<string>): Promise<GitCommitFileCountsData> {
		const unsafeArgs = DataSource.checkUnsafeGitArgs(
			['from', from, 'hash'],
			['to', to === UNCOMMITTED ? null : to, 'hash']
		);
		if (unsafeArgs !== null) return Promise.resolve({ counts: {}, error: unsafeArgs });
		return this.backend.getLineCounts(repo, from, to, paths).then((counts) => {
			return { counts: counts as { [path: string]: GitLineCounts }, error: null };
		}, (error) => {
			return { counts: {}, error: toErrorInfo(error) };
		});
	}

	/**
	 * Get the contents of a file at a specific revision.
	 * @param repo The path of the repository.
	 * @param commitHash The commit hash specifying the revision of the file.
	 * @param filePath The path of the file relative to the repositories root.
	 * @returns The file contents (empty for binary files).
	 */
	public getCommitFile(repo: string, commitHash: string, filePath: string): Promise<string> {
		const unsafeArgs = DataSource.checkUnsafeGitArgs(['commitHash', commitHash, 'hash']);
		if (unsafeArgs !== null) return Promise.reject(unsafeArgs);
		return this.backend.getCommitFile(repo, commitHash, filePath).then((file) => file.contents !== null ? file.contents : '');
	}

	/**
	 * Get the unified diff of a single file between two revisions (used by the Commit Comparison View).
	 * @param repo The path of the repository.
	 * @param fromHash The revision the diff is from.
	 * @param toHash The revision the diff is to ('' compares against the working tree).
	 * @param oldFilePath The relative path of the file on the from-side.
	 * @param newFilePath The relative path of the file on the to-side (differs when renamed).
	 * @returns The unified diff output.
	 */
	public async getCommitFileDiff(repo: string, fromHash: string, toHash: string, oldFilePath: string, newFilePath: string): Promise<string> {
		if (toHash === UNCOMMITTED) toHash = '';
		const fromBase = fromHash.endsWith('^') ? fromHash.slice(0, -1) : fromHash;
		const unsafeArgs = DataSource.checkUnsafeGitArgs(
			['fromHash', fromHash === 'HEAD' ? null : fromBase, 'hash'],
			['toHash', toHash === '' ? null : toHash, 'hash']
		);
		if (unsafeArgs !== null) throw unsafeArgs;

		if (oldFilePath === newFilePath && toHash !== '' && isValidCommitHash(toHash) && fromHash === toHash + '^') {
			// The diff of a single file in a single commit: the engine answers this directly
			return this.backend.getCommitFileDiff(repo, toHash, newFilePath);
		}
		let resolvedFrom = fromHash;
		if (toHash !== '' && fromHash === toHash + '^') {
			// A root commit has no first parent: fall back to the repository's empty tree.
			const hasParent = await this.gitOutput(['rev-parse', '--verify', '--quiet', fromHash], repo, (out) => out.trim() !== '').catch(() => false);
			if (!hasParent) {
				resolvedFrom = await this.getEmptyTreeHash(repo);
			}
		}
		const args = ['diff', '--no-color', '--find-renames', resolvedFrom];
		if (toHash !== '') args.push(toHash);
		args.push('--');
		if (oldFilePath !== newFilePath) args.push(oldFilePath);
		args.push(newFilePath);
		return this.spawnGit(args, repo, stdout => stdout);
	}

	/* Get Data Methods - General */

	/**
	 * Get a lightweight summary (hash, author, date, full message) of each of the given commits,
	 * used by the Commit Comparison View to describe the two commits being compared.
	 * @param repo The path of the repository.
	 * @param commitHashes The hashes of the commits to summarise.
	 * @returns A map of commit hash to summary, or NULL if an error occurred.
	 */
	public getCommitSummaries(repo: string, commitHashes: string[]): Promise<{ [hash: string]: { hash: string, author: string, email: string, date: number, message: string } } | null> {
		return this.backend.getCommitSummaries(repo, commitHashes).then((summaries) => summaries as {
			[hash: string]: { hash: string, author: string, email: string, date: number, message: string }
		}, () => null);
	}

	/**
	 * Get the subject of a commit.
	 * @param repo The path of the repository.
	 * @param commitHash The commit hash.
	 * @returns The subject string, or NULL if an error occurred.
	 */
	public getCommitSubject(repo: string, commitHash: string): Promise<string | null> {
		if (DataSource.checkUnsafeGitArgs(['commitHash', commitHash, 'hash']) !== null) return Promise.resolve(null);
		return this.backend.getCommitSubject(repo, commitHash).catch(() => null);
	}

	/**
	 * Get the URL of a repositories remote.
	 * @param repo The path of the repository.
	 * @param remote The name of the remote.
	 * @returns The URL, or NULL if an error occurred.
	 */
	public getRemoteUrl(repo: string, remote: string): Promise<string | null> {
		if (DataSource.checkUnsafeGitArgs(['remote', remote, 'ref']) !== null) return Promise.resolve(null);
		return this.backend.getRemoteUrl(repo, remote).catch(() => null);
	}

	/**
	 * Check to see if a file has been renamed between a commit and the working tree, and return the new file path.
	 * @param repo The path of the repository.
	 * @param commitHash The commit hash where `oldFilePath` is known to have existed.
	 * @param oldFilePath The file path that may have been renamed.
	 * @returns The new renamed file path, or NULL if either: the file wasn't renamed or the Git command failed to execute.
	 */
	public getNewPathOfRenamedFile(repo: string, commitHash: string, oldFilePath: string) {
		if (DataSource.checkUnsafeGitArgs(['commitHash', commitHash, 'hash']) !== null) return Promise.resolve(null);
		return this.backend.getNewPathOfRenamedFile(repo, commitHash, oldFilePath).catch(() => null);
	}

	/**
	 * Get the details of a tag.
	 * @param repo The path of the repository.
	 * @param tagName The name of the tag.
	 * @returns The tag details.
	 */
	public getTagDetails(repo: string, tagName: string): Promise<GitTagDetailsData> {
		const unsafeArgs = DataSource.checkUnsafeGitArgs(['tagName', tagName, 'ref']);
		if (unsafeArgs !== null) return Promise.resolve({ details: null, error: unsafeArgs });
		if (this.gitExecutable !== null && !doesVersionMeetRequirement(this.gitExecutable.version, GitVersionRequirement.TagDetails)) {
			return Promise.resolve({ details: null, error: constructIncompatibleGitVersionMessage(this.gitExecutable, GitVersionRequirement.TagDetails, 'retrieving Tag Details') });
		}

		return this.backend.getTagDetails(repo, tagName).then(async (details) => ({
			details: await this.verifyTagSignature(repo, tagName, details as unknown as GitTagDetails),
			error: null
		}), (error) => ({
			details: null,
			error: toErrorInfo(error)
		}));
	}

	private async verifyCommitSignature(repo: string, details: GitCommitDetails): Promise<GitCommitDetails> {
		if (
			this.gitExecutable === null ||
			this.backend.name === 'git-cli' ||
			details.signature?.status !== GitSignatureStatus.CannotBeChecked ||
			details.signature?.key !== '' ||
			details.signature?.signer !== ''
		) {
			return details;
		}

		try {
			const signature = await this.backend.getCommitSignature(repo, details.hash);
			return signature === null ? details : { ...details, signature: this.toGitSignature(signature) };
		} catch (error) {
			if (error instanceof GitBackendError) {
				this.logger.log(`Could not verify the signature of ${details.hash}: ${error.message}`);
				return details;
			}
			throw error;
		}
	}

	private async verifyTagSignature(repo: string, tagName: string, details: GitTagDetails): Promise<GitTagDetails> {
		if (
			this.gitExecutable === null ||
			this.backend.name === 'git-cli' ||
			details.signature?.status !== GitSignatureStatus.CannotBeChecked ||
			details.signature?.key !== '' ||
			details.signature?.signer !== ''
		) {
			return details;
		}

		try {
			const signature = await this.backend.getTagSignature(repo, tagName);
			return signature === null ? details : { ...details, signature: this.toGitSignature(signature) };
		} catch (error) {
			if (error instanceof GitBackendError) {
				this.logger.log(`Could not verify the signature of tag ${tagName}: ${error.message}`);
				return details;
			}
			throw error;
		}
	}

	private toGitSignature(signature: BackendGitSignature): GitSignature {
		const status = ({
			G: GitSignatureStatus.GoodAndValid,
			U: GitSignatureStatus.GoodWithUnknownValidity,
			X: GitSignatureStatus.GoodButExpired,
			Y: GitSignatureStatus.GoodButMadeByExpiredKey,
			R: GitSignatureStatus.GoodButMadeByRevokedKey,
			E: GitSignatureStatus.CannotBeChecked,
			B: GitSignatureStatus.Bad
		} as Record<string, GitSignatureStatus>)[signature.status];
		if (status === undefined) {
			throw new Error(`Unknown Git signature status: ${signature.status}`);
		}
		return { key: signature.key, signer: signature.signer, status };
	}

	/**
	 * Get the submodules of a repository.
	 * @param repo The path of the repository.
	 * @returns An array of the paths of the submodules.
	 */
	public getSubmodules(repo: string) {
		// The engines return native-separator paths on Windows, while every repository path Git
		// Graph compares these against is normalised — apply the same normalisation as repoRoot
		return this.backend.getSubmodules(repo).then((submodules) => submodules.map((submodule) => getPathFromUri(vscode.Uri.file(path.normalize(submodule)))), () => []);
	}


	/* Repository Info Methods */

	/**
	 * Check if there are any staged changes in the repository.
	 * @param repo The path of the repository.
	 * @returns TRUE => Staged Changes, FALSE => No Staged Changes.
	 */
	private areStagedChanges(repo: string) {
		// `git diff --cached --name-only` works on both normal commits and unborn HEAD (orphan branches),
		// whereas `git diff-index --cached HEAD` fails when HEAD does not yet exist.
		return this.spawnGit(['diff', '--cached', '--name-only'], repo, (stdout) => stdout.trim() !== '').then(changes => changes, () => false);
	}

	private getEmptyTreeHash(repo: string): Promise<string> {
		const sha1Empty = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
		const sha256Empty = '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321';
		return this.gitOutput(['rev-parse', '--verify', '--quiet', sha1Empty + '^{tree}'], repo, () => sha1Empty)
			.catch(() => this.gitOutput(['rev-parse', '--verify', '--quiet', sha256Empty + '^{tree}'], repo, () => sha256Empty))
			.catch(() => sha1Empty);
	}

	/**
	 * Get the root of the repository containing the specified path.
	 * @param pathOfPotentialRepo The path that is potentially a repository (or is contained within a repository).
	 * @returns STRING => The root of the repository, NULL => `pathOfPotentialRepo` is not in a repository.
	 */
	public repoRoot(pathOfPotentialRepo: string) {
		return this.backend.repoRoot(pathOfPotentialRepo).then((root) => getPathFromUri(vscode.Uri.file(path.normalize(root)))).then(async (pathReturnedByGit) => {
			if (process.platform === 'win32') {
				// On Windows Mapped Network Drives with Git >= 2.25.0, `git rev-parse --show-toplevel` returns the UNC Path for the Mapped Network Drive, instead of the Drive Letter.
				// Attempt to replace the UNC Path with the Drive Letter.
				let driveLetterPathMatch: RegExpMatchArray | null;
				if ((driveLetterPathMatch = pathOfPotentialRepo.match(DRIVE_LETTER_PATH_REGEX)) && !pathReturnedByGit.match(DRIVE_LETTER_PATH_REGEX)) {
					const realPathForDriveLetter = pathWithTrailingSlash(await realpath(driveLetterPathMatch[0], true));
					const lowerReal = realPathForDriveLetter.toLowerCase();
					const lowerReturned = pathReturnedByGit.toLowerCase();
					if (lowerReal !== driveLetterPathMatch[0].toLowerCase() && lowerReturned.startsWith(lowerReal)) {
						pathReturnedByGit = driveLetterPathMatch[0] + pathReturnedByGit.substring(realPathForDriveLetter.length);
					}
				}
			}
			const normCmp = (p: string) => process.platform === 'win32' ? p.toLowerCase() : p;
			const targetNorm = normCmp(pathReturnedByGit);
			let candidate = pathOfPotentialRepo;
			const isUnc = candidate.startsWith('//');
			const minSlashCount = isUnc ? 4 : 1;
			const first = candidate.indexOf('/');
			while (true) {
				if (targetNorm === normCmp(candidate) || targetNorm === normCmp(await realpath(candidate))) return candidate;
				if (isUnc && candidate.split('/').length <= minSlashCount) return pathReturnedByGit;
				const next = candidate.lastIndexOf('/');
				if (first !== next && next > -1) {
					candidate = candidate.substring(0, next);
				} else {
					return pathReturnedByGit;
				}
			}
		}).catch(() => null); // null => path is not in a repo
	}


	/* Git Action Methods - Remotes */

	/**
	 * Add a new remote to a repository.
	 * @param repo The path of the repository.
	 * @param name The name of the remote.
	 * @param url The URL of the remote.
	 * @param pushUrl The Push URL of the remote.
	 * @param fetch Fetch the remote after it is added.
	 * @returns The ErrorInfo from the executed command.
	 */
	public async addRemote(repo: string, name: string, url: string, pushUrl: string | null, fetch: boolean) {
		const unsafeArgs = DataSource.checkUnsafeGitArgs(['name', name, 'ref'], ['url', url, 'url'], ['pushUrl', pushUrl, 'url']);
		if (unsafeArgs !== null) return unsafeArgs;

		let status = await this.runGitCommand(['remote', 'add', name, url], repo);
		if (status !== null) return status;

		if (pushUrl !== null) {
			status = await this.runGitCommand(['remote', 'set-url', name, '--push', pushUrl], repo);
			if (status !== null) return status;
		}

		// The remote set lives in the repository's config, which the engine's warm handle reads
		// once at open time — without this drop the next loadRepoInfo/loadConfig keeps serving
		// the pre-add remote list (the Settings widget would not show the new remote).
		this.closeRepository(repo);

		return fetch ? this.fetch(repo, name, false, false) : null;
	}

	/**
	 * Delete an existing remote from a repository.
	 * @param repo The path of the repository.
	 * @param name The name of the remote.
	 * @returns The ErrorInfo from the executed command.
	 */
	public async deleteRemote(repo: string, name: string) {
		const unsafeArgs = DataSource.checkUnsafeGitArgs(['name', name, 'ref']);
		if (unsafeArgs !== null) return unsafeArgs;

		const status = await this.runGitCommand(['remote', 'remove', name], repo);
		if (status !== null) return status;

		// See addRemote: the engine's config snapshot must not outlive the deletion.
		this.closeRepository(repo);
		return null;
	}

	/**
	 * Edit an existing remote of a repository.
	 * @param repo The path of the repository.
	 * @param nameOld The old name of the remote.
	 * @param nameNew The new name of the remote.
	 * @param urlOld The old URL of the remote.
	 * @param urlNew The new URL of the remote.
	 * @param pushUrlOld The old Push URL of the remote.
	 * @param pushUrlNew The new Push URL of the remote.
	 * @returns The ErrorInfo from the executed command.
	 */
	public async editRemote(repo: string, nameOld: string, nameNew: string, urlOld: string | null, urlNew: string | null, pushUrlOld: string | null, pushUrlNew: string | null) {
		const unsafeArgs = DataSource.checkUnsafeGitArgs(
			['nameOld', nameOld, 'ref'], ['nameNew', nameNew, 'ref'],
			['urlOld', urlOld, 'url'], ['urlNew', urlNew, 'url'],
			['pushUrlOld', pushUrlOld, 'url'], ['pushUrlNew', pushUrlNew, 'url']
		);
		if (unsafeArgs !== null) return unsafeArgs;

		if (nameOld !== nameNew) {
			let status = await this.runGitCommand(['remote', 'rename', nameOld, nameNew], repo);
			if (status !== null) return status;
		}

		if (urlOld !== urlNew) {
			let args = ['remote', 'set-url', nameNew];
			if (urlNew === null) args.push('--delete', urlOld!);
			else if (urlOld === null) args.push('--add', urlNew);
			else args.push(urlNew, urlOld);

			let status = await this.runGitCommand(args, repo);
			if (status !== null) return status;
		}

		if (pushUrlOld !== pushUrlNew) {
			let args = ['remote', 'set-url', '--push', nameNew];
			if (pushUrlNew === null) args.push('--delete', pushUrlOld!);
			else if (pushUrlOld === null) args.push('--add', pushUrlNew);
			else args.push(pushUrlNew, pushUrlOld);

			let status = await this.runGitCommand(args, repo);
			if (status !== null) return status;
		}

		// See addRemote: a rename or URL rewrite changes the config the engine's warm handle
		// froze at open time.
		this.closeRepository(repo);
		return null;
	}

	/**
	 * Prune an existing remote of a repository.
	 * @param repo The path of the repository.
	 * @param name The name of the remote.
	 * @returns The ErrorInfo from the executed command.
	 */
	public pruneRemote(repo: string, name: string) {
		const unsafeArgs = DataSource.checkUnsafeGitArgs(['name', name, 'ref']);
		if (unsafeArgs !== null) return Promise.resolve(unsafeArgs);

		return this.runGitCommand(['remote', 'prune', name], repo);
	}


	/* Git Action Methods - Tags */

	/**
	 * Add a new tag to a commit.
	 * @param repo The path of the repository.
	 * @param tagName The name of the tag.
	 * @param commitHash The hash of the commit the tag should be added to.
	 * @param type Is the tag annotated or lightweight.
	 * @param message The message of the tag (if it is an annotated tag).
	 * @param force Force add the tag, replacing an existing tag with the same name (if it exists).
	 * @returns The ErrorInfo from the executed command.
	 */
	public addTag(repo: string, tagName: string, commitHash: string, type: TagType, message: string, force: boolean) {
		const unsafeArgs = DataSource.checkUnsafeGitArgs(['tagName', tagName, 'ref'], ['commitHash', commitHash, 'hash']);
		if (unsafeArgs !== null) return Promise.resolve(unsafeArgs);

		const args = ['tag'];
		if (force) {
			args.push('-f');
		}
		if (type === TagType.Lightweight) {
			args.push(tagName);
		} else {
			args.push(getConfig().signTags ? '-s' : '-a', tagName, '-m', message);
		}
		args.push(commitHash);
		return this.runGitCommand(args, repo);
	}

	/**
	 * Delete an existing tag from a repository.
	 * @param repo The path of the repository.
	 * @param tagName The name of the tag.
	 * @param deleteOnRemote The name of the remote to delete the tag on, or NULL.
	 * @returns The ErrorInfo from the executed command.
	 */
	public async deleteTag(repo: string, tagName: string, deleteOnRemote: string | null) {
		const unsafeArgs = DataSource.checkUnsafeGitArgs(['tagName', tagName, 'ref'], ['deleteOnRemote', deleteOnRemote, 'ref']);
		if (unsafeArgs !== null) return unsafeArgs;

		if (deleteOnRemote !== null) {
			// Use the fully-qualified `refs/tags/` refspec so a remote branch sharing the tag's name
			// neither triggers an ambiguity error nor gets deleted by mistake.
			let status = await this.runGitCommand(['push', deleteOnRemote, '--delete', 'refs/tags/' + tagName], repo);
			if (status !== null && !status.includes('remote ref does not exist')) return status;
			await this._spawnGit(['update-ref', '-d', 'refs/remotes/' + deleteOnRemote + '/tags/' + tagName], repo, () => {}, true);
		}
		let status = await this.runGitCommand(['tag', '-d', tagName], repo);

		if (status !== null && status.includes('not found') && deleteOnRemote !== null) return null;
		return status;
	}


	/* Git Action Methods - Remote Sync */

	/**
	 * Fetch from the repositories remote(s).
	 * @param repo The path of the repository.
	 * @param remote The remote to fetch, or NULL (fetch all remotes).
	 * @param prune Is pruning enabled.
	 * @param pruneTags Should tags be pruned.
	 * @returns The ErrorInfo from the executed command.
	 */
	public fetch(repo: string, remote: string | null, prune: boolean, pruneTags: boolean) {
		const unsafeArgs = DataSource.checkUnsafeGitArgs(['remote', remote, 'ref']);
		if (unsafeArgs !== null) return Promise.resolve(unsafeArgs);

		let args = ['fetch', remote === null ? '--all' : remote];

		if (prune) {
			args.push('--prune');
		}
		if (pruneTags) {
			if (!prune) {
				return Promise.resolve(t('pruneTagsRequiresPrune'));
			} else if (this.gitExecutable !== null && !doesVersionMeetRequirement(this.gitExecutable.version, GitVersionRequirement.FetchAndPruneTags)) {
				return Promise.resolve(constructIncompatibleGitVersionMessage(this.gitExecutable, GitVersionRequirement.FetchAndPruneTags, t('featurePruningTagsWhenFetching')));
			}
			args.push('--prune-tags');
		}

		return this.runGitCommand(args, repo);
	}

	/**
	 * Push a branch to a remote.
	 * @param repo The path of the repository.
	 * @param branchName The name of the branch to push.
	 * @param remote The remote to push the branch to.
	 * @param setUpstream Set the branches upstream.
	 * @param mode The mode of the push.
	 * @returns The ErrorInfo from the executed command.
	 */
	public async pushBranch(repo: string, branchName: string, remote: string, setUpstream: boolean, mode: GitPushBranchMode, confirmed: boolean = false): Promise<ErrorInfo | LossWarning> {
		if (!ALLOWED_PUSH_MODES.includes(mode)) return 'Invalid push mode.';
		const unsafeArgs = DataSource.checkUnsafeGitArgs(['branchName', branchName, 'ref'], ['remote', remote, 'ref']);
		if (unsafeArgs !== null) return unsafeArgs;
		// A force push rewrites the remote's history: what the remote has that the push does not
		// contain becomes unreachable there. (--force-with-lease is the guarded variant, asked for
		// as such, and is not confirmed a second time.)
		if (mode === GitPushBranchMode.Force && !this.shouldSkipLossWarning(confirmed)) {
			return { message: t('forcePushOverwrites', branchName, remote) };
		}

		let args = ['push'];
		// Fully qualify `refs/heads/` so a tag with the same name doesn't make the src refspec ambiguous.
		args.push(remote, 'refs/heads/' + branchName);
		if (setUpstream) args.push('--set-upstream');
		if (mode !== GitPushBranchMode.Normal) args.push('--' + mode);

		return this.runGitCommand(args, repo);
	}

	/**
	 * Push a branch to multiple remotes.
	 * @param repo The path of the repository.
	 * @param branchName The name of the branch to push.
	 * @param remotes The remotes to push the branch to.
	 * @param setUpstream Set the branches upstream.
	 * @param mode The mode of the push.
	 * @returns The ErrorInfo's from the executed commands.
	 */
	public async pushBranchToMultipleRemotes(repo: string, branchName: string, remotes: string[], setUpstream: boolean, mode: GitPushBranchMode, confirmed: boolean = false): Promise<(ErrorInfo | LossWarning)[]> {
		if (remotes.length === 0) {
			return ['No remote(s) were specified to push the branch ' + branchName + ' to.'];
		}
		if (mode === GitPushBranchMode.Force && !this.shouldSkipLossWarning(confirmed)) {
			const unsafeBranch = DataSource.checkUnsafeGitArgs(['branchName', branchName, 'ref']);
			if (unsafeBranch !== null) return [unsafeBranch];
			return [{ message: t('forcePushOverwrites', branchName, remotes.join(', ')) }];
		}

		const results: (ErrorInfo | LossWarning)[] = [];
		for (let i = 0; i < remotes.length; i++) {
			const result = await this.pushBranch(repo, branchName, remotes[i], setUpstream, mode, confirmed);
			results.push(result);
			if (result !== null) break;
		}
		return results;
	}

	/**
	 * Push a tag to remote(s).
	 * @param repo The path of the repository.
	 * @param tagName The name of the tag to push.
	 * @param remotes The remote(s) to push the tag to.
	 * @param commitHash The commit hash the tag is on.
	 * @param skipRemoteCheck Skip checking that the tag is on each of the `remotes`.
	 * @returns The ErrorInfo's from the executed commands.
	 */
	public async pushTag(repo: string, tagName: string, remotes: string[], commitHash: string, skipRemoteCheck: boolean): Promise<ErrorInfo[]> {
		const unsafeArgs = DataSource.checkUnsafeGitArgs(['tagName', tagName, 'ref'], ['commitHash', commitHash, 'hash']);
		if (unsafeArgs !== null) return [unsafeArgs];

		if (remotes.length === 0) {
			return ['No remote(s) were specified to push the tag ' + tagName + ' to.'];
		}

		const unsafeRemotes = remotes.filter((remote) => !isSafeRefName(remote));
		if (unsafeRemotes.length > 0) {
			return ['Invalid reference name was provided for "remotes"'];
		}

		if (!skipRemoteCheck) {
			const remotesContainingCommit = await this.getRemotesContainingCommit(repo, commitHash, remotes).catch(() => remotes);
			const remotesNotContainingCommit = remotes.filter((remote) => !remotesContainingCommit.includes(remote));
			if (remotesNotContainingCommit.length > 0) {
				return [ErrorInfoExtensionPrefix.PushTagCommitNotOnRemote + JSON.stringify(remotesNotContainingCommit)];
			}
		}

		const results: ErrorInfo[] = [];
		for (let i = 0; i < remotes.length; i++) {
			// Fully qualify `refs/tags/` so a branch with the same name doesn't make the src refspec ambiguous.
			const result = await this.runGitCommand(['push', remotes[i], 'refs/tags/' + tagName], repo);
			results.push(result);
			if (result !== null) break;
		}
		return results;
	}

	/**
	 * Push all local tags to a remote.
	 */
	public pushAllTags(repo: string, remote: string) {
		const unsafeArgs = DataSource.checkUnsafeGitArgs(['remote', remote, 'ref']);
		if (unsafeArgs !== null) return Promise.resolve(unsafeArgs);
		return this.runGitCommand(['push', remote, '--tags'], repo);
	}


	/* Git Action Methods - Branches */

	/**
	 * Checkout a branch in a repository.
	 *
	 * When HEAD is currently detached with commits that no branch, tag, remote or stash keeps
	 * reachable, a data-loss warning is returned for the view to confirm first: switching would
	 * leave them behind, recoverable from the local reflog only until git gc prunes them. A stash
	 * anchors its base commit's history — leaving with a stash on the detached commits loses
	 * nothing, so it is never asked.
	 * @param repo The path of the repository.
	 * @param branchName The name of the branch to checkout.
	 * @param remoteBranch The name of the remote branch to check out (if not NULL).
	 * @param confirmed TRUE when the user already insisted through the warning dialog.
	 * @returns The ErrorInfo from the executed command, or the warning to confirm.
	 */
	public async checkoutBranch(repo: string, branchName: string, remoteBranch: string | null, confirmed: boolean = false): Promise<ErrorInfo | LossWarning> {
		const unsafeArgs = DataSource.checkUnsafeGitArgs(['branchName', branchName, 'ref'], ['remoteBranch', remoteBranch, 'ref']);
		if (unsafeArgs !== null) return unsafeArgs;
		if (!this.shouldSkipLossWarning(confirmed)) {
			const warning = await this.detachedCommitsLossWarning(repo);
			if (warning !== null) return warning;
		}

		let args = ['checkout'];
		if (remoteBranch === null) args.push(branchName, '--');
		else args.push('-b', branchName, remoteBranch, '--');

		return this.runGitCommand(args, repo);
	}

	/**
	 * Count the commits that moving HEAD away from its current position would leave behind:
	 * commits reachable from HEAD but from no branch, tag, remote or stash. Non-zero only while
	 * HEAD is detached and has commits of its own.
	 */
	private async countDetachedOnlyCommits(repo: string): Promise<number> {
		// A stash keeps its base commit's whole history reachable exactly as a branch does, so every
		// stash entry counts as an anchor — not just the refs/stash tip: older entries live only in
		// its reflog. (--all cannot stand in for the explicit roots: it includes HEAD itself, which
		// would silence the guard entirely.) `git stash list` exits 0 with no output when nothing
		// is stashed, so the fallback only masks a git that cannot be spawned at all.
		const stashRoots = await this.gitOutput<string[]>(['stash', 'list', '--format=%H'], repo, (out) =>
			out.split('\n').map((line) => line.trim()).filter((line) => line !== '')
		).catch(() => [] as string[]);
		return this.gitOutput<number>(
			['rev-list', 'HEAD', '--not', '--branches', '--tags', '--remotes', ...stashRoots, '--count'],
			repo,
			(out) => parseInt(out, 10)
		).catch(() => 0);
	}

	/**
	 * Whether a data-loss warning should be bypassed: either the caller already confirmed it,
	 * or the user disabled `git-graph-rs.confirmDataLoss`.
	 */
	private shouldSkipLossWarning(confirmed: boolean): boolean {
		return confirmed || !getConfig().confirmDataLoss;
	}

	/**
	 * The data-loss warning for moving HEAD away from detached commits that no ref or stash keeps
	 * reachable, or NULL when nothing can be lost.
	 * @param anchoredAt A revision that, when it is the current HEAD, anchors the detached
	 *                   commits (a branch being created right at HEAD): nothing is stranded.
	 */
	private async detachedCommitsLossWarning(repo: string, anchoredAt: string | null = null): Promise<LossWarning | null> {
		if (anchoredAt !== null) {
			const head = await this.gitOutput<string>(['rev-parse', 'HEAD'], repo, (out) => out.trim())
				.catch(() => '');
			if (head !== '' && head === anchoredAt) return null;
		}
		const count = await this.countDetachedOnlyCommits(repo);
		if (count <= 0) return null;
		return { message: t('leavingCommitsBehind', count) };
	}

	/**
	 * The data-loss warning for a hard reset while the working tree has uncommitted changes (they
	 * are discarded irrecoverably), or NULL when the tree is clean. The 'HEAD' sentinel is the
	 * "reset uncommitted changes" action itself, which is already an explicit choice to discard.
	 */
	private async hardResetLossWarning(repo: string): Promise<LossWarning | null> {
		const dirty = await this.gitOutput<number>(
			['status', '--porcelain'],
			repo,
			(out) => (out.trim() === '' ? 0 : 1)
		).catch(() => 0);
		if (dirty === 0) return null;
		return { message: t('hardResetLosesChanges') };
	}

	/**
	 * Create a branch at a commit.
	 * @param repo The path of the repository.
	 * @param branchName The name of the branch.
	 * @param commitHash The hash of the commit the branch should be created at.
	 * @param checkout Check out the branch after it is created.
	 * @param force Force create the branch, replacing an existing branch with the same name (if it exists).
	 * @returns The ErrorInfo's from the executed command(s).
	 */
	public async createBranch(repo: string, branchName: string, commitHash: string, checkout: boolean, force: boolean, confirmed: boolean = false): Promise<(ErrorInfo | LossWarning)[]> {
		const unsafeArgs = DataSource.checkUnsafeGitArgs(['branchName', branchName, 'ref'], ['commitHash', commitHash, 'hash']);
		if (unsafeArgs !== null) return [unsafeArgs];

		// `checkout -b` moves HEAD to the new branch: when it points anywhere other than the
		// current HEAD, a detached position's own commits are stranded exactly as by a checkout.
		// The guard must run before ANY command whatever `force` is: with force the checkout runs
		// as a second step, and a warning returned there would sit at statuses[1] — behind the
		// successful branch creation — where the view's warning forwarding (which reads the first
		// element) would miss it and show the warning object as an error string instead.
		if (checkout && !this.shouldSkipLossWarning(confirmed)) {
			const warning = await this.detachedCommitsLossWarning(repo, commitHash);
			if (warning !== null) return [warning];
		}

		const args = [];
		if (checkout && !force) {
			args.push('checkout', '-b');
		} else {
			args.push('branch');
			if (force) {
				args.push('-f');
			}
		}
		args.push(branchName, commitHash);

		const statuses: (ErrorInfo | LossWarning)[] = [await this.runGitCommand(args, repo)];
		if (statuses[0] === null && checkout && force) {
			statuses.push(await this.checkoutBranch(repo, branchName, null, confirmed));
		}
		return statuses;
	}

	/**
	 * Delete a branch in a repository.
	 * @param repo The path of the repository.
	 * @param branchName The name of the branch.
	 * @param force Should force the branch to be deleted (even if not merged).
	 * @returns The ErrorInfo from the executed command.
	 */
	public deleteBranch(repo: string, branchName: string, force: boolean) {
		const unsafeArgs = DataSource.checkUnsafeGitArgs(['branchName', branchName, 'ref']);
		if (unsafeArgs !== null) return Promise.resolve(unsafeArgs);

		return this.runGitCommand(['branch', force ? '-D' : '-d', branchName], repo);
	}

	/**
	 * Delete a remote branch in a repository.
	 * @param repo The path of the repository.
	 * @param branchName The name of the branch.
	 * @param remote The name of the remote to delete the branch on.
	 * @returns The ErrorInfo from the executed command.
	 */
	public async deleteRemoteBranch(repo: string, branchName: string, remote: string) {
		const unsafeArgs = DataSource.checkUnsafeGitArgs(['branchName', branchName, 'ref'], ['remote', remote, 'ref']);
		if (unsafeArgs !== null) return unsafeArgs;

		// Use the fully-qualified `refs/heads/` refspec so a remote tag sharing the branch's name
		// neither triggers an ambiguity error nor gets deleted by mistake.
		let remoteStatus = await this.runGitCommand(['push', remote, '--delete', 'refs/heads/' + branchName], repo);
		if (remoteStatus !== null && (new RegExp('remote ref does not exist', 'i')).test(remoteStatus)) {
			let trackingBranchStatus = await this.runGitCommand(['branch', '-d', '-r', remote + '/' + branchName], repo);
			return trackingBranchStatus === null ? null : 'Branch does not exist on the remote, deleting the remote tracking branch ' + remote + '/' + branchName + '.\n' + trackingBranchStatus;
		}
		return remoteStatus;
	}

	/**
	 * Fetch a remote branch into a local branch.
	 * @param repo The path of the repository.
	 * @param remote The name of the remote containing the remote branch.
	 * @param remoteBranch The name of the remote branch.
	 * @param localBranch The name of the local branch.
	 * @param force Force fetch the remote branch.
	 * @returns The ErrorInfo from the executed command.
	 */
	public async fetchIntoLocalBranch(repo: string, remote: string, remoteBranch: string, localBranch: string, force: boolean, confirmed: boolean = false): Promise<ErrorInfo | LossWarning> {
		const unsafeArgs = DataSource.checkUnsafeGitArgs(['remote', remote, 'ref'], ['remoteBranch', remoteBranch, 'ref'], ['localBranch', localBranch, 'ref']);
		if (unsafeArgs !== null) return unsafeArgs;

		const currentBranch = await this.backend.currentBranchName(repo);

		if (currentBranch === localBranch) {
			if (!force) {
				return this.runGitCommand(['-c', 'core.editor=true', 'pull', remote, remoteBranch], repo, { GIT_EDITOR: 'true' });
			}

			// A forced fetch-into-the-current-branch is a hard reset: uncommitted changes are
			// discarded irrecoverably, so the same loss warning the reset action shows applies.
			if (!this.shouldSkipLossWarning(confirmed)) {
				const warning = await this.hardResetLossWarning(repo);
				if (warning !== null) return warning;
			}

			const fetchArgs = ['fetch', remote, remoteBranch];
			const fetchResult = await this.runGitCommand(fetchArgs, repo);
			if (fetchResult !== null) {
				return fetchResult;
			}
			// Reset to FETCH_HEAD, which is exactly what the fetch above brought down: the
			// remote-tracking ref `remote/remoteBranch` may not exist at all (a branch outside
			// the remote's fetch refspec) or may predate this fetch, and resetting onto it
			// would move the branch somewhere other than what the user just fetched.
			return this.runGitCommand(['reset', '--hard', 'FETCH_HEAD'], repo);
		}

		// If the branch is not checked out, we can use fetch with fully-qualified branch refs
		const args = ['fetch'];
		if (force) {
			args.push('-f');
		}
		args.push(remote, 'refs/heads/' + remoteBranch + ':refs/heads/' + localBranch);
		return this.runGitCommand(args, repo);
	}

	/**
	 * Pull a remote branch into the current branch.
	 * @param repo The path of the repository.
	 * @param branchName The name of the remote branch.
	 * @param remote The name of the remote containing the remote branch.
	 * @param createNewCommit Is `--no-ff` enabled if a merge is required.
	 * @param squash Is `--squash` enabled if a merge is required.
	 * @param rebase Is `--rebase` enabled instead of a merge pull.
	 * @returns The ErrorInfo from the executed command.
	 */
	public pullBranch(repo: string, branchName: string, remote: string, createNewCommit: boolean, squash: boolean, rebase: boolean = false) {
		const unsafeArgs = DataSource.checkUnsafeGitArgs(['branchName', branchName, 'ref'], ['remote', remote, 'ref']);
		if (unsafeArgs !== null) return Promise.resolve(unsafeArgs);

		// Neutralise any interactive editor (e.g. merge.autoEdit=true or exported GIT_EDITOR)
		// so a headless pull never hangs waiting for a terminal.
		const args = ['-c', 'core.editor=true', 'pull'], config = getConfig();
		if (rebase) {
			args.push('--rebase');
		} else if (squash) {
			args.push('--squash');
		} else if (createNewCommit) {
			args.push('--no-ff');
		}
		if (config.signCommits) {
			args.push('-S');
		}
		args.push(remote, branchName);
		return this.runGitCommand(args, repo, { GIT_EDITOR: 'true' }).then((pullStatus) => {
			return pullStatus === null && !rebase && squash
				? this.commitSquashIfStagedChangesExist(repo, remote + '/' + branchName, MergeActionOn.Branch, config.squashPullMessageFormat, config.signCommits)
				: pullStatus;
		});
	}

	/**
	 * Rename a branch in a repository.
	 * @param repo The path of the repository.
	 * @param oldName The old name of the branch.
	 * @param newName The new name of the branch.
	 * @returns The ErrorInfo from the executed command.
	 */
	public renameBranch(repo: string, oldName: string, newName: string) {
		const unsafeArgs = DataSource.checkUnsafeGitArgs(['oldName', oldName, 'ref'], ['newName', newName, 'ref']);
		if (unsafeArgs !== null) return Promise.resolve(unsafeArgs);

		return this.runGitCommand(['branch', '-m', oldName, newName], repo);
	}


	/* Git Action Methods - Branches & Commits */

	/**
	 * Merge a branch or commit into the current branch.
	 * @param repo The path of the repository.
	 * @param obj The object to be merged into the current branch.
	 * @param actionOn Is the merge on a branch, remote-tracking branch or commit.
	 * @param createNewCommit Is `--no-ff` enabled.
	 * @param squash Is `--squash` enabled.
	 * @param noCommit Is `--no-commit` enabled.
	 * @returns The ErrorInfo from the executed command.
	 */
	public merge(repo: string, obj: string, actionOn: MergeActionOn, createNewCommit: boolean, squash: boolean, noCommit: boolean) {
		const unsafeArgs = actionOn === MergeActionOn.Commit
			? DataSource.checkUnsafeGitArgs(['obj', obj, 'hash'])
			: DataSource.checkUnsafeGitArgs(['obj', obj, 'ref']);
		if (unsafeArgs !== null) return Promise.resolve(unsafeArgs);

		// Neutralise any interactive editor (e.g. merge.autoEdit=true or exported GIT_EDITOR)
		// so a headless merge never hangs waiting for a terminal.
		const args = ['-c', 'core.editor=true', 'merge', obj], config = getConfig();
		if (squash) {
			args.push('--squash');
		} else if (createNewCommit) {
			args.push('--no-ff');
		}
		if (noCommit) {
			args.push('--no-commit');
		}
		if (config.signCommits) {
			args.push('-S');
		}
		return this.runGitCommand(args, repo, { GIT_EDITOR: 'true' }).then((mergeStatus) => {
			return mergeStatus === null && squash && !noCommit
				? this.commitSquashIfStagedChangesExist(repo, obj, actionOn, config.squashMergeMessageFormat, config.signCommits)
				: mergeStatus;
		});
	}

	/**
	 * Rebase the current branch on a branch or commit.
	 * @param repo The path of the repository.
	 * @param obj The object the current branch will be rebased onto.
	 * @param actionOn Is the rebase on a branch or commit.
	 * @param ignoreDate Is `--ignore-date` enabled.
	 * @param interactive Should the rebase be performed interactively.
	 * @param autosquash Is `--autosquash` enabled (interactive rebase only: it has no effect on
	 * a headless rebase without an explicit `rebase.autoSquash` config).
	 * @returns The ErrorInfo from the executed command.
	 */
	public rebase(repo: string, obj: string, actionOn: RebaseActionOn, ignoreDate: boolean, interactive: boolean, autosquash: boolean = false, autostash: boolean = false) {
		const unsafeArgs = actionOn === RebaseActionOn.Branch
			? DataSource.checkUnsafeGitArgs(['obj', obj, 'ref'])
			: DataSource.checkUnsafeGitArgs(['obj', obj, 'hash']);
		if (unsafeArgs !== null) return Promise.resolve(unsafeArgs);

		if (interactive) {
			// The object is safely quoted for the shell of the integrated terminal, so that it
			// cannot escape the argument in the command sent to it (POSIX single-quote rules
			// would have allowed a branch containing `&` to inject commands on cmd.exe).
			let terminalObj: string;
			if (actionOn === RebaseActionOn.Branch) {
				const quoted = quoteForShell(obj, detectTerminalShellKind());
				if (quoted === null) return Promise.resolve(t('unsafeForTerminal', obj));
				terminalObj = quoted;
			} else {
				// A commit hash (validated above) can never contain shell metacharacters
				terminalObj = obj;
			}
			return this.openGitTerminal(
				repo,
				'rebase --interactive ' + (autosquash ? '--autosquash ' : '') + (autostash ? '--autostash ' : '') + (getConfig().signCommits ? '-S ' : '') + terminalObj,
				'Rebase on "' + (actionOn === RebaseActionOn.Branch ? obj : abbrevCommit(obj)) + '"'
			);
		} else {
			const args = ['-c', 'core.editor=true', 'rebase', obj];
			if (ignoreDate) {
				args.push('--ignore-date');
			}
			if (autostash) {
				args.push('--autostash');
			}
			if (getConfig().signCommits) {
				args.push('-S');
			}
			return this.runGitCommand(args, repo, { GIT_EDITOR: 'true' });
		}
	}

	/**
	 * Format a single commit as a standard Git patch (`git format-patch -1 --stdout`).
	 */
	public formatPatch(repo: string, commitHash: string): Promise<string> {
		const unsafeArgs = DataSource.checkUnsafeGitArgs(['commitHash', commitHash, 'hash']);
		if (unsafeArgs !== null) return Promise.reject(unsafeArgs);
		return this.gitOutput(['format-patch', '-1', '--stdout', commitHash], repo, (stdout) => stdout);
	}

	/**
	 * Optionally stage all working tree changes and create a commit (or amend HEAD).
	 */
	public async stageAndCommit(repo: string, message: string, stageAll: boolean, amend: boolean = false): Promise<ErrorInfo> {
		if (stageAll) {
			const addErr = await this.runGitCommand(['add', '-A'], repo);
			if (addErr !== null) return addErr;
		}
		const args = ['-c', 'core.editor=true', 'commit'];
		if (amend) args.push('--amend');
		if (message.trim() !== '') {
			args.push('-m', message);
		} else if (amend) {
			args.push('--no-edit');
		}
		if (getConfig().signCommits) args.push('-S');
		return this.runGitCommand(args, repo, { GIT_EDITOR: 'true' });
	}


	/* Git Action Methods - Branches & Tags */

	/**
	 * Create an archive of a repository at a specific reference, and save to disk.
	 * @param repo The path of the repository.
	 * @param ref The reference of the revision to archive.
	 * @param outputFilePath The file path that the archive should be saved to.
	 * @param type The type of archive.
	 * @returns The ErrorInfo from the executed command.
	 */
	public archive(repo: string, ref: string, outputFilePath: string, type: 'tar' | 'zip') {
		const unsafeArgs = DataSource.checkUnsafeGitArgs(['ref', ref, 'ref']);
		if (unsafeArgs !== null) return Promise.resolve(unsafeArgs);

		return this.runGitCommand(['archive', '--format=' + type, '-o', outputFilePath, ref], repo);
	}


	/* Git Action Methods - Commits */

	/**
	 * Checkout a commit in a repository.
	 * @param repo The path of the repository.
	 * @param commitHash The hash of the commit to check out.
	 * @returns The ErrorInfo from the executed command.
	 */
	public async checkoutCommit(repo: string, commitHash: string, confirmed: boolean = false): Promise<ErrorInfo | LossWarning> {
		const unsafeArgs = DataSource.checkUnsafeGitArgs(['commitHash', commitHash, 'hash']);
		if (unsafeArgs !== null) return unsafeArgs;
		// Moving to another commit strands the current detached position's own commits just as
		// switching to a branch does.
		if (!this.shouldSkipLossWarning(confirmed)) {
			const warning = await this.detachedCommitsLossWarning(repo);
			if (warning !== null) return warning;
		}

		return this.runGitCommand(['checkout', commitHash], repo);
	}

	/**
	 * Cherrypick a commit in a repository.
	 * @param repo The path of the repository.
	 * @param commitHash The hash of the commit to be cherry picked.
	 * @param parentIndex The parent index if the commit is a merge.
	 * @param recordOrigin Is `-x` enabled.
	 * @param noCommit Is `--no-commit` enabled.
	 * @returns The ErrorInfo from the executed command.
	 */
	public cherrypickCommit(repo: string, commitHash: string, parentIndex: number, recordOrigin: boolean, noCommit: boolean) {
		const unsafeArgs = DataSource.checkUnsafeGitArgs(['commitHash', commitHash, 'hash']);
		if (unsafeArgs !== null) return Promise.resolve(unsafeArgs);

		const args = ['-c', 'core.editor=true', 'cherry-pick'];
		if (noCommit) {
			args.push('--no-commit');
		}
		if (recordOrigin) {
			args.push('-x');
		}
		if (getConfig().signCommits) {
			args.push('-S');
		}
		if (parentIndex > 0) {
			args.push('-m', parentIndex.toString());
		}
		args.push(commitHash);
		return this.runGitCommand(args, repo, { GIT_EDITOR: 'true' });
	}

	/**
	 * Commit the currently staged changes as a `fixup!` commit of a target commit, ready to be
	 * folded in later by an interactive rebase with `--autosquash`. Git resolves the target's
	 * subject and prefixes it itself; no subject lookup is done here.
	 * @param repo The path of the repository.
	 * @param commitHash The hash of the commit the staged changes are a fixup of.
	 * @returns The ErrorInfo from the executed command.
	 */
	public createFixupCommit(repo: string, commitHash: string) {
		const unsafeArgs = DataSource.checkUnsafeGitArgs(['commitHash', commitHash, 'hash']);
		if (unsafeArgs !== null) return Promise.resolve(unsafeArgs);

		const args = ['commit', '--fixup', commitHash];
		if (getConfig().signCommits) {
			args.push('-S');
		}
		return this.runGitCommand(args, repo);
	}

	/**
	 * Commit the currently staged changes as a `squash!` commit of a target commit, ready to be
	 * folded in later by an interactive rebase with `--autosquash`.
	 * @param repo The path of the repository.
	 * @param commitHash The hash of the commit the staged changes are a squash of.
	 * @returns The ErrorInfo from the executed command.
	 */
	public createSquashCommit(repo: string, commitHash: string) {
		const unsafeArgs = DataSource.checkUnsafeGitArgs(['commitHash', commitHash, 'hash']);
		if (unsafeArgs !== null) return Promise.resolve(unsafeArgs);

		// Unlike --fixup, `git commit --squash` opens an editor for the message — a spawned Git
		// process with no terminal blocks on it forever. --no-edit takes Git's own generated
		// "squash! <target subject>" message (the exact subject the autosquash flow expects).
		const args = ['commit', '--squash', commitHash, '--no-edit'];
		if (getConfig().signCommits) {
			args.push('-S');
		}
		return this.runGitCommand(args, repo);
	}

	/**
	 * Drop a commit in a repository.
	 * @param repo The path of the repository.
	 * @param commitHash The hash of the commit to drop.
	 * @returns The ErrorInfo from the executed command.
	 */
	public dropCommit(repo: string, commitHash: string) {
		const unsafeArgs = DataSource.checkUnsafeGitArgs(['commitHash', commitHash, 'hash']);
		if (unsafeArgs !== null) return Promise.resolve(unsafeArgs);

		const args = ['-c', 'core.editor=true', 'rebase'];
		if (getConfig().signCommits) {
			args.push('-S');
		}
		args.push('--onto', commitHash + '^', commitHash);
		return this.runGitCommand(args, repo, { GIT_EDITOR: 'true' });
	}

	/**
	 * Reset the current branch to a specified commit.
	 * @param repo The path of the repository.
	 * @param commit The hash of the commit that the current branch should be reset to.
	 * @param resetMode The mode of the reset.
	 * @returns The ErrorInfo from the executed command.
	 */
	public async resetToCommit(repo: string, commit: string, resetMode: GitResetMode, confirmed: boolean = false): Promise<ErrorInfo | LossWarning> {
		if (!ALLOWED_RESET_MODES.includes(resetMode)) return 'Invalid reset mode.';
		if (commit !== 'HEAD') {
			// 'HEAD' is the sentinel used to reset uncommitted changes, and isn't a commit hash
			const unsafeArgs = DataSource.checkUnsafeGitArgs(['commit', commit, 'hash']);
			if (unsafeArgs !== null) return unsafeArgs;
			// A hard reset to a commit throws away whatever the working tree holds, unasked
			if (resetMode === GitResetMode.Hard && !this.shouldSkipLossWarning(confirmed)) {
				const warning = await this.hardResetLossWarning(repo);
				if (warning !== null) return warning;
			}
		}

		return this.runGitCommand(['reset', '--' + resetMode, commit], repo);
	}

	/**
	 * Revert a commit in a repository.
	 * @param repo The path of the repository.
	 * @param commitHash The hash of the commit to revert.
	 * @param parentIndex The parent index if the commit is a merge.
	 * @returns The ErrorInfo from the executed command.
	 */
	public revertCommit(repo: string, commitHash: string, parentIndex: number) {
		const unsafeArgs = DataSource.checkUnsafeGitArgs(['commitHash', commitHash, 'hash']);
		if (unsafeArgs !== null) return Promise.resolve(unsafeArgs);

		const args = ['revert', '--no-edit'];
		if (getConfig().signCommits) {
			args.push('-S');
		}
		if (parentIndex > 0) {
			args.push('-m', parentIndex.toString());
		}
		args.push(commitHash);
		return this.runGitCommand(args, repo);
	}

	/**
	 * Undo the last commit in a repository (soft reset to HEAD^).
	 * @param repo The path of the repository.
	 * @returns The ErrorInfo from the executed command.
	 */
	public async undoLastCommit(repo: string) {
		// A root (initial) commit has no parent `HEAD^`: `git update-ref -d HEAD` undoes it while
		// leaving all its files staged in the index, matching `git reset --soft HEAD^` semantics.
		// Refuse to delete a detached HEAD directly (there is no branch ref to unwind).
		const parents = await this.gitOutput(['rev-list', '--parents', '-n', '1', 'HEAD'], repo, (stdout) => stdout.trim().split(/\s+/).filter(Boolean)).catch(() => [] as string[]);
		if (parents.length === 1) {
			const headRef = await this.gitOutput(['symbolic-ref', '-q', 'HEAD'], repo, (stdout) => stdout.trim()).catch(() => '');
			if (headRef === '') {
				return 'Cannot undo the initial commit while HEAD is detached.';
			}
			return this.runGitCommand(['update-ref', '-d', headRef], repo);
		}
		return this.runGitCommand(['reset', '--soft', 'HEAD^'], repo);
	}

	/**
	 * Amend the last commit in a repository, keeping the existing commit message and staged changes.
	 * @param repo The path of the repository.
	 * @returns The ErrorInfo from the executed command.
	 */
	public amendLastCommit(repo: string): Promise<ErrorInfo> {
		const args = ['commit', '--amend', '--no-edit'];
		if (getConfig().signCommits) {
			args.push('-S');
		}
		return this.runGitCommand(args, repo);
	}

	/**
	 * Reset the current branch to its upstream (remote tracking) branch, keeping all changes staged (soft reset).
	 * @param repo The path of the repository.
	 * @returns The ErrorInfo from the executed command.
	 */
	public resetCurrentBranchToRemote(repo: string): Promise<ErrorInfo> {
		return this.runGitCommand(['reset', '--soft', '@{upstream}'], repo);
	}

	/**
	 * Get the name of the upstream (remote tracking) branch of the current branch, or NULL if it has none.
	 * @param repo The path of the repository.
	 */
	public async getCurrentBranchUpstream(repo: string): Promise<string | null> {
		return this.backend.getCurrentBranchUpstream(repo).catch(() => null);
	}

	/**
	 * Edit the commit message of any local commit that has not been pushed to a remote.
	 *
	 * HEAD is amended directly (`git commit --amend --only -m`); an earlier commit is reworded through an
	 * automated `git rebase -i`: the sequence editor replaces the commit's `pick` line with `reword`
	 * and the commit-message editor writes the new message, so no interactive terminal is needed and
	 * the surrounding history is preserved verbatim. The rebase is aborted (restoring the previous
	 * state, and with --autostash the working tree) if it fails part-way.
	 * @param repo The path to the repository.
	 * @param commitHash The commit hash to edit the message of.
	 * @param message The new commit message.
	 * @returns The ErrorInfo from the executed command.
	 */
	public async editCommitMessage(repo: string, commitHash: string, message: string, authorName?: string, authorEmail?: string): Promise<ErrorInfo> {
		const unsafeArgs = DataSource.checkUnsafeGitArgs(['commitHash', commitHash, 'hash']);
		if (unsafeArgs !== null) return unsafeArgs;

		// The commit's new author in git's "Name <email>" form (an empty email is written as "<>",
		// which git records as a name-only author — a bare name is read as an existing-author match),
		// or null when the caller left the author unchanged
		const author = typeof authorName === 'string' && authorName.trim() !== ''
			? (typeof authorEmail === 'string' && authorEmail.trim() !== '' ? `${authorName} <${authorEmail}>` : `${authorName} <>`)
			: null;

		try {
			const fullCommitHash = await this.spawnGit(['rev-parse', '--verify', commitHash + '^{commit}'], repo, (stdout) => stdout.trim());
			const headCommit = await this.spawnGit(['rev-parse', 'HEAD'], repo, (stdout) => stdout.trim());
			const isHead = headCommit === fullCommitHash;

			if (!isHead) {
				// The commit must be part of the current branch's history for the rebase to reach it
				const isAncestor = await this._spawnGit(['merge-base', '--is-ancestor', fullCommitHash, 'HEAD'], repo, () => true).then(() => true, () => false);
				if (!isAncestor) return t('amendNotAncestor');
			}

			// The view only offers Edit Message for non-merge, local-only commits; the host
			// re-validates both requirements for HEAD and ancestor commits alike.
			const parents = await this.spawnGit(['rev-list', '--parents', '-n', '1', fullCommitHash], repo, (stdout) => stdout.trim().split(/\s+/));
			if (parents.length > 2) return t('amendMergeCommit');

			// Editing a commit any remote already contains would rewrite published history
			const knownRemotes = await this.getRemotes(repo);
			const containingRemotes = await this.getRemotesContainingCommit(repo, fullCommitHash, knownRemotes);
			if (containingRemotes.length > 0) return t('amendPushedCommit', containingRemotes.join(', '));

			if (isHead) {
				// `--only` keeps the amend message/author-only: a bare `git commit --amend` folds the index's
				// staged changes into the rewritten commit, silently consuming the user's uncommitted work.
				// `--allow-empty` allows editing the message/author of empty commits as well.
				const args = ['commit', '--amend', '--only', '--allow-empty'];
				if (author !== null) args.push('--author=' + author);
				args.push('-m', message);
				if (getConfig().signCommits) {
					args.push('-S');
				}
				return this.runGitCommand(args, repo);
			}

			// `commit.cleanup=verbatim` prevents `reword` from stripping `#`-prefixed lines (such as
			// `#123` issue references or Markdown headings) when applying the user's new message.
			// `--rebase-merges` (Git >= 2.22) preserves merge commits between `fullCommitHash` and HEAD.
			const supportsRebaseMerges = this.gitExecutable === null || doesVersionMeetRequirement(this.gitExecutable.version, '2.22.0' as GitVersionRequirement);
			const rebaseArgs = parents.length === 1
				? ['-c', 'rebase.abbreviateCommands=false', '-c', 'commit.cleanup=verbatim', 'rebase', '-i', '--autostash', ...(supportsRebaseMerges ? ['--rebase-merges'] : []), '--root']
				: ['-c', 'rebase.abbreviateCommands=false', '-c', 'commit.cleanup=verbatim', 'rebase', '-i', '--autostash', ...(supportsRebaseMerges ? ['--rebase-merges'] : []), fullCommitHash + '^'];
			// Recreated commits are only signed when asked for explicitly: the rebase itself and
			// the exec'd amend must both carry the sign flag, or a signature-bearing branch loses
			// its signatures after a reword.
			const signCommits = getConfig().signCommits;
			if (signCommits) {
				rebaseArgs.push('-S');
			}

			// An interactive rebase must never resume or clobber one that is already in progress:
			// detect a live rebase-merge/rebase-apply directory first, and only run `rebase
			// --abort` in the failure path below when our rebase actually created one.
			const gitDirOutput = await this.spawnGit(['rev-parse', '--git-dir'], repo, (stdout) => stdout.trim());
			const gitDir = path.isAbsolute(gitDirOutput) ? gitDirOutput : path.join(repo, gitDirOutput);
			const rebaseMergeDir = path.join(gitDir, 'rebase-merge');
			const rebaseApplyDir = path.join(gitDir, 'rebase-apply');
			if (fs.existsSync(rebaseMergeDir) || fs.existsSync(rebaseApplyDir)) {
				return t('amendRebaseInProgress');
			}

			// Use a private 0700 temp directory and pass all dynamic paths/values via environment
			// variables so spaces, quotes, `$`, or backticks cannot escape shell quoting.
			const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gg-amend-'));
			if (process.platform !== 'win32') fs.chmodSync(tempDir, 0o700);
			const seqEditorFile = path.join(tempDir, 'seq.js');
			const msgEditorFile = path.join(tempDir, 'msg.js');
			const amendHelperFile = path.join(tempDir, 'amend.js');
			const startedMarkerFile = path.join(tempDir, 'started');
			const messageFile = path.join(tempDir, 'message.txt');
			const authorFile = path.join(tempDir, 'author.txt');
			const extraEnv: { [key: string]: string } = {
				GIT_SEQUENCE_EDITOR: '"$GG_AMEND_NODE" "$GG_AMEND_SEQ_SCRIPT"',
				GIT_EDITOR: '"$GG_AMEND_NODE" "$GG_AMEND_MSG_SCRIPT"',
				GG_AMEND_NODE: process.execPath,
				GG_AMEND_GIT: this.gitExecutable?.path ?? 'git',
				GG_AMEND_SEQ_SCRIPT: seqEditorFile,
				GG_AMEND_MSG_SCRIPT: msgEditorFile,
				GG_AMEND_AMEND_SCRIPT: amendHelperFile,
				GG_AMEND_STARTED_MARKER: startedMarkerFile,
				GG_AMEND_COMMIT_HASH: fullCommitHash,
				GG_AMEND_MESSAGE: messageFile,
				GG_AMEND_SIGN: signCommits ? '1' : '0',
				// The extension host may run inside the Electron binary; without this an
				// Electron process.execPath would launch a window instead of the editor script
				ELECTRON_RUN_AS_NODE: '1'
			};
			if (author !== null) {
				extraEnv.GG_AMEND_AUTHOR_FILE = authorFile;
			}

			let rebaseStarted = false;
			try {
				fs.writeFileSync(seqEditorFile, author === null
					? 'const fs=require("fs");const hash=process.env.GG_AMEND_COMMIT_HASH;const todo=process.argv[process.argv.length-1];fs.writeFileSync(process.env.GG_AMEND_STARTED_MARKER,"1");const text=fs.readFileSync(todo,"utf8").replace(/^pick ([0-9a-f]+)/gm,(line,abbrev)=>hash.startsWith(abbrev)?line.replace(/^pick/,"reword"):line);fs.writeFileSync(todo,text);'
					: 'const fs=require("fs");const hash=process.env.GG_AMEND_COMMIT_HASH;const todo=process.argv[process.argv.length-1];fs.writeFileSync(process.env.GG_AMEND_STARTED_MARKER,"1");const amend=\'exec "$GG_AMEND_NODE" "$GG_AMEND_AMEND_SCRIPT"\';const text=fs.readFileSync(todo,"utf8").replace(/^pick ([0-9a-f]+)[^\\r\\n]*/gm,(line,abbrev)=>hash.startsWith(abbrev)?line+"\\n"+amend:line);fs.writeFileSync(todo,text);');
				fs.writeFileSync(msgEditorFile, 'const fs=require("fs");fs.writeFileSync(process.argv[process.argv.length-1],fs.readFileSync(process.env.GG_AMEND_MESSAGE,"utf8"));');
				if (author !== null) {
					fs.writeFileSync(amendHelperFile, 'const cp=require("child_process"),fs=require("fs");const args=["commit","--amend","--only","--allow-empty","--no-edit","--author="+fs.readFileSync(process.env.GG_AMEND_AUTHOR_FILE,"utf8"),"-F",process.env.GG_AMEND_MESSAGE];if(process.env.GG_AMEND_SIGN==="1")args.push("-S");const res=cp.spawnSync(process.env.GG_AMEND_GIT||"git",args,{stdio:"inherit"});process.exit(res.status===null?1:res.status);');
					fs.writeFileSync(authorFile, author);
				}
				fs.writeFileSync(messageFile, message);
				rebaseStarted = true;
				return await this._spawnGit(rebaseArgs, repo, () => null, false, extraEnv);
			} catch (errorMessage) {
				// Only abort if our sequence editor actually ran and git left a live rebase state dir.
				if (rebaseStarted && fs.existsSync(startedMarkerFile) && (fs.existsSync(rebaseMergeDir) || fs.existsSync(rebaseApplyDir))) {
					await this._spawnGit(['rebase', '--abort'], repo, () => null, true);
				}
				return errorMessage as ErrorInfo;
			} finally {
				try {
					fs.rmSync(tempDir, { recursive: true, force: true });
				} catch (_) { }
			}
		} catch (error) {
			return toErrorInfo(error);
		}
	}


	/* Git Action Methods - Config */

	/**
	 * Set a configuration value for a repository.
	 * @param repo The path of the repository.
	 * @param key The Git Config Key to be set.
	 * @param value The value to be set.
	 * @param location The location where the configuration value should be set.
	 * @returns The ErrorInfo from the executed command.
	 */
	public async setConfigValue(repo: string, key: GitConfigKey, value: string, location: GitConfigLocation) {
		if (!ALLOWED_CONFIG_KEYS.includes(key) || !ALLOWED_CONFIG_LOCATIONS.includes(location)) {
			return 'Invalid Git configuration key or location.';
		}
		const status = await this.runGitCommand(['config', '--' + location, key, value], repo);
		if (status !== null) return status;
		if (location === GitConfigLocation.Global) {
			this.backend.closeAllRepositories();
			this.invalidateConfigCache(null);
		} else {
			this.closeRepository(repo);
		}
		return null;
	}

	/**
	 * Unset a configuration value for a repository.
	 * @param repo The path of the repository.
	 * @param key The Git Config Key to be unset.
	 * @param location The location where the configuration value should be unset.
	 * @returns The ErrorInfo from the executed command.
	 */
	public async unsetConfigValue(repo: string, key: GitConfigKey, location: GitConfigLocation) {
		if (!ALLOWED_CONFIG_KEYS.includes(key) || !ALLOWED_CONFIG_LOCATIONS.includes(location)) {
			return 'Invalid Git configuration key or location.';
		}
		const status = await this.runGitCommand(['config', '--' + location, '--unset-all', key], repo);
		if (status !== null) return status;
		if (location === GitConfigLocation.Global) {
			this.backend.closeAllRepositories();
			this.invalidateConfigCache(null);
		} else {
			this.closeRepository(repo);
		}
		return null;
	}


	/* Git Action Methods - Uncommitted */

	/**
	 * Clean the untracked files in a repository.
	 * @param repo The path of the repository.
	 * @param directories Is `-d` enabled.
	 * @returns The ErrorInfo from the executed command.
	 */
	public cleanUntrackedFiles(repo: string, directories: boolean) {
		return this.runGitCommand(['clean', '-f' + (directories ? 'd' : '')], repo);
	}


	/* Git Action Methods - File */

	/**
	 * Reset a file to the specified revision.
	 * @param repo The path of the repository.
	 * @param commitHash The commit to reset the file to.
	 * @param filePath The file to reset.
	 * @returns The ErrorInfo from the executed command.
	 */
	public resetFileToRevision(repo: string, commitHash: string, filePath: string) {
		const unsafeArgs = DataSource.checkUnsafeGitArgs(['commitHash', commitHash, 'hash']);
		if (unsafeArgs !== null) return Promise.resolve(unsafeArgs);

		return this.runGitCommand(['checkout', commitHash, '--', filePath], repo);
	}


	/* Git Action Methods - Stash */

	/**
	 * Apply a stash in a repository.
	 * @param repo The path of the repository.
	 * @param selector The selector of the stash.
	 * @param reinstateIndex Is `--index` enabled.
	 * @returns The ErrorInfo from the executed command.
	 */
	public applyStash(repo: string, selector: string, reinstateIndex: boolean) {
		const unsafeArgs = DataSource.checkUnsafeGitArgs(['selector', selector, 'stash']);
		if (unsafeArgs !== null) return Promise.resolve(unsafeArgs);

		let args = ['stash', 'apply'];
		if (reinstateIndex) args.push('--index');
		args.push(selector);

		return this.runGitCommand(args, repo);
	}

	/**
	 * Create a branch from a stash.
	 * @param repo The path of the repository.
	 * @param selector The selector of the stash.
	 * @param branchName The name of the branch to be created.
	 * @returns The ErrorInfo from the executed command.
	 */
	public async branchFromStash(repo: string, selector: string, branchName: string, confirmed: boolean = false): Promise<ErrorInfo | LossWarning> {
		const unsafeArgs = DataSource.checkUnsafeGitArgs(['selector', selector, 'stash'], ['branchName', branchName, 'ref']);
		if (unsafeArgs !== null) return unsafeArgs;
		// `stash branch` moves HEAD to the new branch, rooted at the stash's base commit: exactly
		// like `checkout`, it strands the current detached position's own commits when there is one.
		if (!this.shouldSkipLossWarning(confirmed)) {
			const warning = await this.detachedCommitsLossWarning(repo);
			if (warning !== null) return warning;
		}

		return this.runGitCommand(['stash', 'branch', branchName, selector], repo);
	}

	/**
	 * Drop a stash in a repository.
	 * @param repo The path of the repository.
	 * @param selector The selector of the stash.
	 * @returns The ErrorInfo from the executed command.
	 */
	public dropStash(repo: string, selector: string) {
		const unsafeArgs = DataSource.checkUnsafeGitArgs(['selector', selector, 'stash']);
		if (unsafeArgs !== null) return Promise.resolve(unsafeArgs);

		return this.runGitCommand(['stash', 'drop', selector], repo);
	}

	/**
	 * Pop a stash in a repository.
	 * @param repo The path of the repository.
	 * @param selector The selector of the stash.
	 * @param reinstateIndex Is `--index` enabled.
	 * @returns The ErrorInfo from the executed command.
	 */
	public popStash(repo: string, selector: string, reinstateIndex: boolean) {
		const unsafeArgs = DataSource.checkUnsafeGitArgs(['selector', selector, 'stash']);
		if (unsafeArgs !== null) return Promise.resolve(unsafeArgs);

		let args = ['stash', 'pop'];
		if (reinstateIndex) args.push('--index');
		args.push(selector);

		return this.runGitCommand(args, repo);
	}

	/**
	 * Push the uncommitted changes to a stash.
	 * @param repo The path of the repository.
	 * @param message The message of the stash.
	 * @param includeUntracked Is `--include-untracked` enabled.
	 * @returns The ErrorInfo from the executed command.
	 */
	public pushStash(repo: string, message: string, includeUntracked: boolean, staged: boolean = false): Promise<ErrorInfo> {
		if (this.gitExecutable === null) {
			return Promise.resolve(unableToFindGitMsg());
		} else if (!doesVersionMeetRequirement(this.gitExecutable.version, GitVersionRequirement.PushStash)) {
			return Promise.resolve(constructIncompatibleGitVersionMessage(this.gitExecutable, GitVersionRequirement.PushStash));
		}

		let args = ['stash', 'push'];
		if (staged) args.push('--staged');
		else if (includeUntracked) args.push('--include-untracked');
		if (message !== '') args.push('--message', message);
		return this.runGitCommand(args, repo);
	}

	/**
	 * Clear all stashes in a repository (`git stash clear`).
	 */
	public clearStashes(repo: string): Promise<ErrorInfo> {
		return this.runGitCommand(['stash', 'clear'], repo);
	}


	/* Public Utils */

	/**
	 * Opens an external directory diff for the specified commits.
	 * @param repo The path of the repository.
	 * @param fromHash The commit hash the diff is from.
	 * @param toHash The commit hash the diff is to.
	 * @param isGui Is the external diff tool GUI based.
	 * @returns The ErrorInfo from the executed command.
	 */
	public async openExternalDirDiff(repo: string, fromHash: string, toHash: string, isGui: boolean) {
		// The hashes are interpolated into a shell command sent to the integrated terminal when the
		// external diff tool is not GUI based, so they must be validated to prevent command injection.
		const unsafeArgs = DataSource.checkUnsafeGitArgs(
			['fromHash', fromHash === UNCOMMITTED ? null : fromHash, 'hash'],
			['toHash', toHash === UNCOMMITTED ? null : toHash, 'hash']
		);
		if (unsafeArgs !== null) return unsafeArgs;

		if (this.gitExecutable === null) {
			return unableToFindGitMsg();
		}

		const args = ['difftool', '--dir-diff'];
		const config = getConfig(repo);
		if (config.extDiffToolArgs && config.extDiffToolArgs.length > 0) {
			args.push(...config.extDiffToolArgs);
		}
		if (isGui) {
			args.push('-g');
		}
		if (fromHash === toHash) {
			if (toHash === UNCOMMITTED) {
				args.push('HEAD');
			} else {
				const hasParent = await this.gitOutput(['rev-parse', '--verify', '--quiet', toHash + '^'], repo, (out) => out.trim() !== '').catch(() => false);
				if (hasParent) {
					args.push(toHash + '^..' + toHash);
				} else {
					args.push((await this.getEmptyTreeHash(repo)) + '..' + toHash);
				}
			}
		} else {
			if (toHash === UNCOMMITTED) {
				args.push(fromHash);
			} else {
				args.push(fromHash + '..' + toHash);
			}
		}
		if (isGui) {
			this.logger.log('External diff tool is being opened (' + args[args.length - 1] + ')');
			this.runGitCommand(args, repo).then((errorInfo) => {
				this.logger.log('External diff tool has exited (' + args[args.length - 1] + ')');
				if (errorInfo !== null) {
					const errorMessage = errorInfo.replace(EOL_REGEX, ' ');
					this.logger.logError(errorMessage);
					showErrorMessage(errorMessage);
				}
			});
		} else {
			const shellKind = detectTerminalShellKind();
			const quotedArgs: string[] = [];
			for (const arg of args) {
				const quoted = /^[A-Za-z0-9_.^~:=/-]+$/.test(arg) ? arg : quoteForShell(arg, shellKind);
				if (quoted === null) return t('unsafeForTerminal', arg);
				quotedArgs.push(quoted);
			}
			openGitTerminal(repo, this.gitExecutable.path, quotedArgs.join(' '), t('openExternalDirDiffTerminalName'));
		}
		return new Promise<ErrorInfo>((resolve) => setTimeout(() => resolve(null), 1500));
	}

	/**
	 * Open a new terminal, set up the Git executable, and optionally run a command.
	 * @param repo The path of the repository.
	 * @param command The command to run.
	 * @param name The name for the terminal.
	 * @returns The ErrorInfo from opening the terminal.
	 */
	public openGitTerminal(repo: string, command: string | null, name: string) {
		return new Promise<ErrorInfo>((resolve) => {
			if (this.gitExecutable === null) {
				resolve(unableToFindGitMsg());
			} else {
				openGitTerminal(repo, this.gitExecutable.path, command, name);
				setTimeout(() => resolve(null), 1000);
			}
		});
	}


	/* Private Data Providers */

	/**
	 * Get the full commit message bodies of a batch of commits, on demand (the commit list only
	 * carries subjects, so bodies are only fetched when they are actually displayed).
	 * @param repo The path of the repository.
	 * @param commitHashes The hashes of the commits (validated, as they arrive from the webview).
	 * @returns A hash -> full message body mapping.
	 */
	public getCommitBodies(repo: string, commitHashes: ReadonlyArray<string>): Promise<{ [hash: string]: string }> {
		const hashes = commitHashes.filter((hash) => isValidCommitHash(hash));
		if (hashes.length === 0) return Promise.resolve({});
		return this.backend.getCommitBodies(repo, hashes);
	}


	/**
	 * Get the configuration list of a repository.
	 * @param repo The path of the repository.
	 * @param location The location of the configuration to be listed.
	 * @returns A set of key-value pairs of Git configuration records.
	 */
	private getConfigList(repo: string, location?: GitConfigLocation): Promise<GitConfigSet> {
		return this.backend.getConfigList(repo, location === GitConfigLocation.Global ? 'global' : 'local');
	}

	/**
	 * Count the commits reachable from the currently shown refs but NOT from the given hash, i.e.
	 * the number of commits newer than it. Used by the webview to jump directly to a pinned commit
	 * with a single loadCommits request instead of paging through the history. The count
	 * deliberately ignores the author / path filters, so it is an upper bound of the commit's
	 * position in the view — loading this many commits is always sufficient to include it.
	 * @param repo The path of the repository.
	 * @param branches The currently shown branches, or NULL (show all).
	 * @param hash The full hash of the commit to jump to.
	 * @param showRemoteBranches Are remote branches shown.
	 * @param includeCommitsMentionedByReflogs Are commits mentioned by reflogs shown.
	 * @returns The number of commits before the hash, or NULL if the hash is unknown to Git.
	 */
	public countCommitsBefore(repo: string, branches: ReadonlyArray<string> | null, hash: string, showRemoteBranches: boolean, includeCommitsMentionedByReflogs: boolean): Promise<number | null> {
		if (DataSource.checkUnsafeGitArgs(['hash', hash, 'hash']) !== null) return Promise.resolve(null);
		const refs = branches === null ? null : branches.filter((branch) => isSafeRefName(branch) || isValidCommitHash(branch) || branch.startsWith('--glob='));
		return this.backend.countCommitsBefore(repo, refs, hash, showRemoteBranches, includeCommitsMentionedByReflogs).catch(() => <number | null>null);
	}






	/**
	 * Get all of the remotes that contain the specified commit hash.
	 * @param repo The path of the repository.
	 * @param commitHash The commit hash to test.
	 * @param knownRemotes The list of known remotes to check for.
	 * @returns A promise resolving to a list of remote names.
	 */
	private getRemotesContainingCommit(repo: string, commitHash: string, knownRemotes: string[]) {
		return this.spawnGit(['branch', '-r', '--no-color', '--contains=' + commitHash], repo, (stdout) => {
			// Get the names of all known remote branches that contain commitHash
			const branchNames = stdout.split(EOL_REGEX)
				.filter((line) => line.length > 2)
				.map((line) => line.substring(2).split(' -> ')[0])
				.filter((branchName) => !INVALID_BRANCH_REGEXP.test(branchName));

			// Get all the remotes that are the prefix of at least one remote branch name
			return knownRemotes.filter((knownRemote) => {
				const knownRemotePrefix = knownRemote + '/';
				return branchNames.some((branchName) => branchName.startsWith(knownRemotePrefix));
			});
		});
	}


	/**
	 * Get the names of the remotes of a repository.
	 * @param repo The path of the repository.
	 * @returns An array of remote names.
	 */
	private getRemotes(repo: string) {
		return this.backend.getRemotes(repo).then((remotes) => [...remotes]);
	}

	/**
	 * Get the number of uncommitted changes in a repository.
	 * @param repo The path of the repository.
	 * @returns The number of uncommitted changes.
	 */
	public getUncommittedChanges(repo: string) {
		return this.backend.getUncommittedChangeCount(repo, getConfig().showUntrackedFiles);
	}



	/* Private Utils */

	/**
	 * Check if there are staged changes that resulted from a squash merge, and if so, commit them.
	 * @param repo The path of the repository.
	 * @param obj The object being squash merged into the current branch.
	 * @param actionOn Is the merge on a branch, remote-tracking branch or commit.
	 * @param squashMessageFormat The format to be used in the commit message of the squash.
	 * @returns The ErrorInfo from the executed command.
	 */
	private commitSquashIfStagedChangesExist(repo: string, obj: string, actionOn: MergeActionOn, squashMessageFormat: SquashMessageFormat, signCommits: boolean): Promise<ErrorInfo> {
		return this.areStagedChanges(repo).then((changes) => {
			if (changes) {
				const args = ['-c', 'core.editor=true', 'commit'];
				if (signCommits) {
					args.push('-S');
				}
				if (squashMessageFormat === SquashMessageFormat.Default) {
					args.push('-m', 'Merge ' + actionOn.toLowerCase() + ' \'' + obj + '\'');
				} else {
					args.push('--no-edit');
				}
				return this.runGitCommand(args, repo, { GIT_EDITOR: 'true' });
			} else {
				return null;
			}
		});
	}

	/**
	 * Run a Git command (typically for a Git Graph View action).
	 * @param args The arguments to pass to Git.
	 * @param repo The repository to run the command in.
	 * @param extraEnv Environment variables layered over the inherited process environment for
	 * this one invocation (they win, after the askpass variables).
	 * @param signal When the token aborts, the Git child process is killed and the run rejects -
	 * used by the Gerrit integration to stop a stalled remote operation at its timeout instead of
	 * leaving the ssh child running for the rest of the session.
	 * @returns The returned ErrorInfo (suitable for being sent to the Git Graph View).
	 */
	public runGitCommand(args: string[], repo: string, extraEnv: { [key: string]: string } | null = null, signal?: AbortLike): Promise<ErrorInfo> {
		// Any of these commands may change the repository's refs, so the cached ref read is dropped
		this.invalidateRefCache(repo);
		return this._spawnGit(args, repo, () => null, false, extraEnv, signal).catch((errorMessage: string) => errorMessage);
	}

	/**
	 * Run a Git command that reads a command stream from its standard input (e.g.
	 * `git update-ref --stdin`, used to batch many ref updates into a single Git process).
	 * @param args The arguments to pass to Git.
	 * @param repo The repository to run the command in.
	 * @param input The command stream to write to the standard input of the Git process.
	 * @returns The returned ErrorInfo (suitable for being sent to the Git Graph View).
	 */
	public runGitCommandWithInput(args: string[], repo: string, input: string): Promise<ErrorInfo> {
		// Any of these commands may change the repository's refs, so the cached ref read is dropped
		this.invalidateRefCache(repo);
		return new Promise<ErrorInfo>((resolve) => {
			if (this.gitExecutable === null) {
				return resolve(unableToFindGitMsg());
			}

			const cmd = cp.spawn(this.gitExecutable.path, args, {
				cwd: repo,
				stdio: ['pipe', 'ignore', 'pipe'],
				env: Object.assign({}, process.env, this.askpassManager.getEnv())
			});
			// stderr is concatenated from raw chunks: joining strings per-chunk can split a
			// multi-byte UTF-8 character across a chunk boundary and corrupt it.
			const stderrChunks: Buffer[] = [];
			cmd.stderr.on('data', (d: Buffer) => { stderrChunks.push(d); });
			cmd.on('error', (error) => resolve(error.message));
			cmd.on('close', (code) => resolve(code === 0 ? null : getErrorMessage(null, Buffer.alloc(0), Buffer.concat(stderrChunks).toString())));
			cmd.stdin.on('error', () => { /* ignore EPIPE: the command already failed */ });
			cmd.stdin.end(input);

			this.logger.logCmd('git', args);
		});
	}

	/**
	 * Run a Git command that reads from standard input and whose `stdout` is the data being
	 * requested (e.g. `git cat-file --batch-check`, used to check which of a batch of hashes are
	 * still present in the object database). Unlike `runGitCommandWithInput`, this does not
	 * invalidate the ref cache: it is a read, not a write.
	 * @param args The arguments to pass to Git.
	 * @param repo The repository to run the command in.
	 * @param input The command stream to write to the standard input of the Git process.
	 * @param resolveValue A callback invoked to resolve the data from `stdout`.
	 * @returns A promise resolving to the resolved value, or rejecting with the failure reason.
	 */
	public gitOutputWithInput<T>(args: string[], repo: string, input: string, resolveValue: { (stdout: string): T }): Promise<T> {
		return new Promise<T>((resolve, reject) => {
			if (this.gitExecutable === null) {
				return reject(unableToFindGitMsg());
			}

			const cmd = cp.spawn(this.gitExecutable.path, args, {
				cwd: repo,
				env: Object.assign({}, process.env, this.askpassManager.getEnv())
			});
			// Both streams are concatenated from raw chunks: joining strings per-chunk can split
			// a multi-byte UTF-8 character across a chunk boundary and corrupt it.
			const stdoutChunks: Buffer[] = [], stderrChunks: Buffer[] = [];
			cmd.stdout.on('data', (d: Buffer) => { stdoutChunks.push(d); });
			cmd.stderr.on('data', (d: Buffer) => { stderrChunks.push(d); });
			cmd.on('error', (error) => reject(error.message));
			cmd.on('close', (code) => code === 0
				? resolve(resolveValue(Buffer.concat(stdoutChunks).toString()))
				: reject(getErrorMessage(null, Buffer.concat(stdoutChunks), Buffer.concat(stderrChunks).toString())));
			cmd.stdin.on('error', () => { /* ignore EPIPE: the command already failed */ });
			cmd.stdin.end(input);

			this.logger.logCmd('git', args);
		});
	}

	/**
	 * Spawn Git, with the return value resolved from `stdout` as a string (public wrapper used by the Git Graph View).
	 * @param args The arguments to pass to Git.
	 * @param repo The repository to run the command in.
	 * @param resolveValue A callback invoked to resolve the data from `stdout`.
	 * @param signal When the token aborts, the Git child process is killed and the run rejects.
	 */
	public gitOutput<T>(args: string[], repo: string, resolveValue: { (stdout: string): T }, signal?: AbortLike) {
		return this._spawnGit(args, repo, (stdout) => resolveValue(stdout.toString()), false, null, signal);
	}

	/**
	 * Spawn Git, with the return value resolved from the command's combined `stdout` and `stderr`
	 * as strings. `git push` writes its human-readable report — including a Gerrit change URL —
	 * to `stderr`, so callers that mine it for a URL need both streams.
	 * @param args The arguments to pass to Git.
	 * @param repo The repository to run the command in.
	 * @param resolveValue A callback invoked to resolve the data from `stdout` and `stderr`.
	 */
	public gitOutputWithStderr<T>(args: string[], repo: string, resolveValue: { (stdout: string, stderr: string): T }) {
		return this._spawnGit(args, repo, (stdout, stderr) => resolveValue(stdout.toString(), stderr));
	}

	/**
	 * Spawn Git for a streaming read: unlike the buffered helpers, the caller consumes the
	 * child's `stdout` directly and destroys the process when done. Used by the hex comparison
	 * view to read byte ranges of large blobs without ever buffering a whole blob.
	 * @param args The arguments to pass to Git.
	 * @param repo The repository to run the command in.
	 * @returns The spawned Git child process.
	 */
	public spawnGitStream(args: string[], repo: string): cp.ChildProcess {
		if (this.gitExecutable === null) {
			throw new Error(unableToFindGitMsg());
		}
		const child = cp.spawn(this.gitExecutable.path, args, {
			cwd: repo,
			env: Object.assign({}, process.env, this.askpassManager.getEnv())
		});
		this.logger.logCmd('git', args);
		return child;
	}

	/**
	 * Read one blob's byte size in-process via the Rust engine (used by HexDiff / ImageCompare
	 * to avoid spawning `git cat-file -s`). Rejects when the engine cannot answer so the caller
	 * falls back to `spawnGitStream`.
	 */
	public getBlobSize(repo: string, revision: string, filePath: string): Promise<number | null> {
		if (this.gerritEngine === null || this.backend.name === 'git-cli') {
			return Promise.reject(new GitBackendError('Unsupported', 'Native blob size lookup is unavailable'));
		}
		return this.gerritEngine.getBlobSize(repo, revision, filePath);
	}

	/**
	 * Read one blob's raw bytes in-process via the Rust engine (used by HexDiff / ImageCompare
	 * to avoid spawning `git cat-file blob` for blobs up to 32 MiB). Rejects when the engine
	 * cannot answer so the caller falls back to `spawnGitStream`.
	 */
	public getBlobBytes(repo: string, revision: string, filePath: string): Promise<Buffer | null> {
		if (this.gerritEngine === null || this.backend.name === 'git-cli') {
			return Promise.reject(new GitBackendError('Unsupported', 'Native blob read is unavailable'));
		}
		return this.gerritEngine.getBlobBytes(repo, revision, filePath);
	}

	/**
	 * Spawn Git, with the return value resolved from `stdout` as a string.
	 * @param args The arguments to pass to Git.
	 * @param repo The repository to run the command in.
	 * @param resolveValue A callback invoked to resolve the data from `stdout`.
	 */
	private spawnGit<T>(args: string[], repo: string, resolveValue: { (stdout: string): T }) {
		return this.gitOutput(args, repo, resolveValue);
	}

	/**
	 * Spawn Git, with the return value resolved from `stdout` as a buffer.
	 * @param args The arguments to pass to Git.
	 * @param repo The repository to run the command in.
	 * @param resolveValue A callback invoked to resolve the data from `stdout` and `stderr`.
	 * @param ignoreExitCode Ignore the exit code returned by Git (default: `FALSE`).
	 * @param extraEnv Additional environment variables layered over the process and askpass environments.
	 * @param signal When the token aborts, the Git child process is killed and the run rejects.
	 */
	private _spawnGit<T>(args: string[], repo: string, resolveValue: { (stdout: Buffer, stderr: string): T }, ignoreExitCode: boolean = false, extraEnv: { [key: string]: string } | null = null, signal?: AbortLike) {
		return new Promise<T>((resolve, reject) => {
			if (this.gitExecutable === null) {
				return reject(unableToFindGitMsg());
			}
			// An abort that landed before this call must not spawn Git at all (the listener path
			// below could only kill it after the fact).
			if (signal !== undefined && signal.aborted) {
				return reject('The operation was cancelled.');
			}

			// The command is logged with how long it took, once it has finished: that duration is
			// what makes the opt-in session log analysable for performance (scripts/analyze-log.mjs).
			const started = Date.now();
			const child = cp.spawn(this.gitExecutable.path, args, {
				cwd: repo,
				env: Object.assign({}, process.env, this.askpassManager.getEnv(), extraEnv)
			});
			// An already-settled run leaves the listener behind for nothing: the settle path below
			// removes it, and the token's own contract never fires a listener registered after the
			// abort.
			let onAbort: (() => void) | null = null;
			if (signal !== undefined) {
				onAbort = () => {
					if (process.platform === 'win32' && typeof child.pid === 'number') {
						cp.spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }).on('error', () => { });
					} else {
						child.kill();
					}
					reject('The operation was cancelled.');
				};
				signal.addEventListener('abort', onAbort);
			}
			resolveSpawnOutput(child).then((values) => {
				if (signal !== undefined && onAbort !== null) signal.removeEventListener('abort', onAbort);
				this.logger.logCmd('git', args, Date.now() - started);
				const status = values[0], stdout = values[1], stderr = values[2];
				if (status.code === 0 || ignoreExitCode) {
					try {
						resolve(resolveValue(stdout, stderr));
					} catch (error) {
						reject(toErrorInfo(error));
					}
				} else {
					reject(getErrorMessage(status.error, stdout, stderr));
				}
			}, (error) => {
				if (signal !== undefined && onAbort !== null) signal.removeEventListener('abort', onAbort);
				reject(toErrorInfo(error));
			});
		});
	}
}


/**
 * Get the specified config value from a set of key-value config pairs.
 * @param configs A set key-value pairs of Git configuration records.
 * @param key The key of the desired config.
 * @returns The value for `key` if it exists, otherwise NULL.
 */
function getConfigValue(configs: GitConfigSet, key: string) {
	return typeof configs[key] !== 'undefined' ? configs[key] : null;
}

/**
 * Read a rebase's step counter out of two single-integer marker files in its state directory
 * (`rebase-merge/msgnum` + `rebase-merge/end`, or `rebase-apply/next` + `rebase-apply/last`).
 * @param stepFile The path of the file holding the current step number.
 * @param totalFile The path of the file holding the total number of steps.
 * @returns The progress, or NULL if either file is missing or not a plain integer.
 */
function readRebaseProgress(stepFile: string, totalFile: string): { step: number, total: number } | null {
	const step = readIntFile(stepFile), total = readIntFile(totalFile);
	return step !== null && total !== null ? { step, total } : null;
}

function readIntFile(file: string): number | null {
	try {
		const value = parseInt(fs.readFileSync(file).toString().trim(), 10);
		return isNaN(value) ? null : value;
	} catch (_) {
		return null;
	}
}

function statPath(filePath: string): Promise<fs.Stats> {
	return new Promise((resolve, reject) => {
		fs.stat(filePath, (err, stats) => {
			if (err !== null && err !== undefined) reject(err);
			else resolve(stats);
		});
	});
}

function readTextFile(filePath: string): Promise<string> {
	return new Promise((resolve, reject) => {
		fs.readFile(filePath, 'utf8', (err, data) => {
			if (err !== null && err !== undefined) reject(err);
			else resolve(data);
		});
	});
}

/**
 * Produce a suitable error message from a spawned Git command that terminated with an erroneous status code.
 * @param error An error generated by JavaScript (optional).
 * @param stdoutBuffer A buffer containing the data outputted to `stdout`.
 * @param stderr A string containing the data outputted to `stderr`.
 * @returns A suitable error message.
 */
function getErrorMessage(error: Error | null, stdoutBuffer: Buffer, stderr: string) {
	let stdout = stdoutBuffer.toString(), lines: string[];
	if (stdout !== '' || stderr !== '') {
		lines = (stderr + stdout).split(EOL_REGEX);
		if (lines[lines.length - 1] === '') lines.pop();
	} else if (error) {
		lines = error.message.split(EOL_REGEX);
	} else {
		lines = [];
	}
	return lines.join('\n');
}


/* Types */

interface GitBranchData {
	branches: string[];
	/** The checked-out branch's short name, or null when HEAD is detached. */
	head: string | null;
	error: ErrorInfo;
}

export interface GitCommitData {
	commits: GitCommit[];
	head: string | null;
	tags: string[];
	/**
	 * The branch name list of the ref scan this page was built from — the same list `getRepoInfo`
	 * returns, riding along so a deferred view load can complete the branch dropdown without a
	 * second scan. Absent on error.
	 */
	branches?: string[];
	moreCommitsAvailable: boolean;
	error: ErrorInfo;
}

export interface GitCommitDetailsData {
	commitDetails: GitCommitDetails | null;
	error: ErrorInfo;
}

export interface GitReflogData {
	entries: GitReflogEntry[];
	moreAvailable: boolean;
	error: ErrorInfo;
}

interface GitCommitComparisonData {
	fileChanges: GitFileChange[];
	error: ErrorInfo;
}

export interface GitCommitFileCountsData {
	counts: { [path: string]: GitLineCounts };
	error: ErrorInfo;
}

type GitConfigSet = { [key: string]: string };

interface GitRepoInfo extends GitBranchData {
	remotes: string[];
	stashes: GitStash[];
	tags: string[];
}

interface GitRepoConfigData {
	config: GitRepoConfig | null;
	error: ErrorInfo;
}

interface GitTagDetailsData {
	details: GitTagDetails | null;
	error: ErrorInfo;
}
