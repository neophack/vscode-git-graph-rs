import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { Logger } from './logger';
import { getPathFromStr, getPathFromUri } from './utils/paths';

const FILE_CHANGE_REGEX = /(^\.git\/(config|index|packed-refs|shallow|HEAD|MERGE_HEAD|CHERRY_PICK_HEAD|REVERT_HEAD|BISECT_LOG|rebase-merge\/.*|rebase-apply\/.*|reftable\/.*|logs\/refs\/stash|refs\/stash|refs\/heads\/.*|refs\/remotes\/.*|refs\/tags\/.*|refs\/replace\/.*)$)|(^(?!\.git).*$)|(^\.git[^\/]+$)/;

/**
 * Paths whose modification can change the commit graph itself (the checked-out branch, any ref,
 * reftable updates, in-progress operation markers, or the config Git reads when walking it).
 * Everything else matching `FILE_CHANGE_REGEX` - working tree files, `.git/index`, top-level
 * `.git*` files - only affects the "Uncommitted Changes" count, which is computed per refresh
 * outside the commit cache; clearing that cache for them would force the staged reload whose
 * intermediate response strips the remote refs (the pill flicker / double shape change this
 * classification exists to prevent). `packed-refs` and `reftable/*` are included because refs
 * stored there are updated in place without touching loose ref files, and operation markers
 * (`MERGE_HEAD`, `CHERRY_PICK_HEAD`, `REVERT_HEAD`, `rebase-merge/*`, `rebase-apply/*`) are
 * included so external conflict starts/aborts refresh the conflict banner and graph state.
 */
const COMMITS_AFFECTED_REGEX = /^\.git\/(config|HEAD|packed-refs|shallow|MERGE_HEAD|CHERRY_PICK_HEAD|REVERT_HEAD|BISECT_LOG|rebase-merge\/.*|rebase-apply\/.*|reftable\/.*|logs\/refs\/stash|refs\/.*)$/;

/**
 * Watches a Git repository for file events.
 */
export class RepoFileWatcher {
	private readonly logger: Logger;
	private readonly repoChangeCallback: (commitsAffected: boolean) => void;
	private readonly repoConfigChangeCallback: (() => void) | null;
	private repo: string | null = null;
	private repoReal: string | null = null;
	private externalGitDir: string | null = null;
	private externalGitDirReal: string | null = null;
	private commonGitDir: string | null = null;
	private commonGitDirReal: string | null = null;
	private fsWatcher: vscode.FileSystemWatcher | null = null;
	private fsWatcherGit: vscode.FileSystemWatcher | null = null;
	private fsWatcherCommonGit: vscode.FileSystemWatcher | null = null;
	private refreshTimeout: NodeJS.Timeout | null = null;
	private configChangeTimeout: NodeJS.Timeout | null = null;
	private pendingCommitsAffected: boolean = false;
	/**
	 * A repo change event arrived while muted. The watcher is muted for the whole duration of every
	 * message the extension host handles (Git actions above all, but also the view's plain data
	 * requests), so dropping muted events - as this once did - lost real user changes whenever they
	 * raced one of those windows: a commit made in a terminal or by VS Code's own Git while the
	 * webview was loading data simply never refreshed the view. The event is remembered instead and
	 * its refresh runs once the mute ends.
	 */
	private pendingRefreshWhileMuted: boolean = false;
	private muteCount: number = 0;
	private resumeAt: number = 0;

	/**
	 * Creates a RepoFileWatcher.
	 * @param logger The Git Graph Logger instance.
	 * @param repoChangeCallback A callback to be invoked when a file event occurs in the repository.
	 * The argument tells whether any event of the debounce window can have changed the commit graph
	 * (a ref, HEAD or the Git config), as opposed to only the working tree status.
	 * @param repoConfigChangeCallback An optional callback to be invoked when the repository's
	 * `.git/config` file is modified (even while muted, so caches are never left stale).
	 */
	constructor(logger: Logger, repoChangeCallback: (commitsAffected: boolean) => void, repoConfigChangeCallback: (() => void) | null = null) {
		this.logger = logger;
		this.repoChangeCallback = repoChangeCallback;
		this.repoConfigChangeCallback = repoConfigChangeCallback;
	}

	/**
	 * Start watching a repository for file events.
	 * @param repo The path of the repository to watch.
	 */
	public start(repo: string) {
		if (this.fsWatcher !== null) {
			// If there is an existing File System Watcher, stop it
			this.stop();
		}

		// Normalise to the POSIX-style separator `getPathFromUri` produces for every event URI:
		// `refresh` computes each event's repo-relative path by prefix-matching against this path,
		// so a native-separator path (e.g. `path.join` output) would make every comparison miss on
		// Windows and misclassify ref changes as working-tree-only events.
		this.repo = getPathFromStr(repo);
		this.repoReal = safeRealpathDiff(this.repo);
		this.externalGitDir = resolveExternalGitDir(this.repo);
		this.externalGitDirReal = this.externalGitDir !== null ? safeRealpathDiff(this.externalGitDir) : null;
		this.commonGitDir = this.externalGitDir !== null ? resolveCommonGitDir(this.externalGitDir) : null;
		this.commonGitDirReal = this.commonGitDir !== null ? safeRealpathDiff(this.commonGitDir) : null;
		// Create a File System Watcher for all events within the specified repository
		this.fsWatcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(repo, '**'));
		this.fsWatcher.onDidCreate(uri => this.refresh(uri, true));
		this.fsWatcher.onDidChange(uri => this.refresh(uri, true));
		this.fsWatcher.onDidDelete(uri => this.refresh(uri, true));

		this.fsWatcherGit = this.externalGitDir !== null
			? vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(this.externalGitDir, '**'))
			: vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(repo, '.git/**'));
		this.fsWatcherGit.onDidCreate(uri => this.refresh(uri, false));
		this.fsWatcherGit.onDidChange(uri => this.refresh(uri, false));
		this.fsWatcherGit.onDidDelete(uri => this.refresh(uri, false));

		if (this.commonGitDir !== null) {
			this.fsWatcherCommonGit = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(this.commonGitDir, '**'));
			this.fsWatcherCommonGit.onDidCreate(uri => this.refresh(uri, false));
			this.fsWatcherCommonGit.onDidChange(uri => this.refresh(uri, false));
			this.fsWatcherCommonGit.onDidDelete(uri => this.refresh(uri, false));
		}

		this.logger.log('Started watching repo: ' + repo);
	}

	/**
	 * Get the repository currently being watched.
	 * @returns The path of the repository, or NULL if no repository is being watched.
	 */
	public getRepo(): string | null {
		return this.repo;
	}

	/**
	 * Stop watching the repository for file events.
	 */
	public stop() {
		if (this.fsWatcher !== null) {
			// If there is an existing File System Watcher, stop it
			this.fsWatcher.dispose();
			this.fsWatcher = null;
		}
		if (this.fsWatcherGit !== null) {
			this.fsWatcherGit.dispose();
			this.fsWatcherGit = null;
		}
		if (this.fsWatcherCommonGit !== null) {
			this.fsWatcherCommonGit.dispose();
			this.fsWatcherCommonGit = null;
		}
		this.repo = null;
		this.repoReal = null;
		this.externalGitDir = null;
		this.externalGitDirReal = null;
		this.commonGitDir = null;
		this.commonGitDirReal = null;
		if (this.refreshTimeout !== null) {
			// If a timeout is active, clear it
			clearTimeout(this.refreshTimeout);
			this.refreshTimeout = null;
		}
		if (this.configChangeTimeout !== null) {
			clearTimeout(this.configChangeTimeout);
			this.configChangeTimeout = null;
		}
		this.pendingCommitsAffected = false;
		this.pendingRefreshWhileMuted = false;
	}

	/**
	 * Dispose the watcher and clear any pending timers.
	 */
	public dispose() {
		this.stop();
	}

	/**
	 * Whether file events are currently muted (i.e. one or more Git Graph actions are in flight).
	 */
	public isMuted(): boolean {
		return this.muteCount > 0;
	}

	/**
	 * Mute file events - Used to prevent many file events from being triggered when a Git action is
	 * executed by the Git Graph View. Mute requests are counted, so that concurrent Git actions each
	 * need to be completed (via a call to `unmute`) before file events are resumed.
	 */
	public mute() {
		this.muteCount++;
	}

	/**
	 * Unmute file events - Used to resume normal watching after a Git action executed by the Git
	 * Graph View has completed. The mute count is clamped at zero to recover from any unbalanced
	 * unmute call.
	 */
	public unmute() {
		if (this.muteCount > 0) this.muteCount--;
		this.resumeAt = (new Date()).getTime() + 1500;
		if (this.muteCount === 0 && this.pendingRefreshWhileMuted) {
			// Run the refresh of the events that arrived while muted, deferred past the
			// post-action suppression window exactly like an event arriving just after an action
			this.pendingRefreshWhileMuted = false;
			this.scheduleRefresh();
		}
	}


	/**
	 * Handle a file event triggered by the File System Watcher.
	 * @param uri The URI of the file that the event occurred on.
	 */
	private refresh(uri: vscode.Uri, fromWorktreeWatcher: boolean = false) {
		if (this.repo === null) return;
		const fullPath = getPathFromUri(uri);
		let relativePath: string;
		const extRel = matchPrefix(fullPath, this.externalGitDir, this.externalGitDirReal);
		const commonRel = extRel === null ? matchPrefix(fullPath, this.commonGitDir, this.commonGitDirReal) : null;
		const repoRel = extRel === null && commonRel === null ? matchPrefix(fullPath, this.repo, this.repoReal) : null;
		if (extRel !== null) {
			relativePath = '.git/' + extRel;
		} else if (commonRel !== null) {
			// Only shared metadata lives in commondir; per-worktree files like HEAD/index belong to the main worktree.
			if (commonRel !== 'config' && commonRel !== 'packed-refs' && commonRel !== 'shallow' && commonRel !== 'logs/refs/stash' && !commonRel.startsWith('refs/') && !commonRel.startsWith('reftable/')) return;
			relativePath = '.git/' + commonRel;
		} else if (repoRel !== null) {
			relativePath = repoRel;
		} else {
			relativePath = fullPath;
		}
		if (fromWorktreeWatcher && this.externalGitDir === null && (relativePath === '.git' || relativePath.startsWith('.git/'))) {
			return;
		}
		if (relativePath === '.git/config') {
			// Config modifications must invalidate caches even while muted (Git actions run by the
			// Git Graph View itself may change the config). Fire immediately on the leading edge
			// and throttle subsequent writes for 100ms to coalesce multi-write bursts.
			if (this.repoConfigChangeCallback !== null && this.configChangeTimeout === null) {
				this.repoConfigChangeCallback();
				this.configChangeTimeout = setTimeout(() => {
					this.configChangeTimeout = null;
				}, 100);
			}
		}
		if (!relativePath.match(FILE_CHANGE_REGEX)) return;

		// Accumulate the classification across the debounce window: a `git commit` writes the index
		// AND the branch ref as separate events, and the callback must fire once with the union.
		this.pendingCommitsAffected = this.pendingCommitsAffected || COMMITS_AFFECTED_REGEX.test(relativePath);

		if (this.muteCount > 0) {
			// An event inside a mute window is DEFERRED until after the window, never dropped:
			// whether the event was caused by one of this extension's own Git actions or by the
			// user committing at just the wrong moment cannot be told apart here, and a dropped
			// event means a repository change that nothing else will detect.
			this.pendingRefreshWhileMuted = true;
			return;
		}
		this.scheduleRefresh();
	}

	/**
	 * (Re)schedule the debounced repo change callback. An event arriving inside the post-action
	 * suppression window is pushed to after the window: whether it was caused by one of this
	 * extension's own Git actions or by the user cannot be told apart here.
	 */
	private scheduleRefresh() {
		const delay = Math.max(750, this.resumeAt - (new Date()).getTime());
		if (this.refreshTimeout !== null) {
			clearTimeout(this.refreshTimeout);
		}
		this.refreshTimeout = setTimeout(() => {
			this.refreshTimeout = null;
			if (this.muteCount > 0) {
				// A mute window opened after this refresh was scheduled (e.g. a Git action started
				// inside the debounce window): firing now would read the repository mid-action.
				// Defer the callback past the window, like an event arriving inside it — the
				// accumulated classification is kept for the rescheduled refresh.
				this.pendingRefreshWhileMuted = true;
				return;
			}
			const commitsAffected = this.pendingCommitsAffected;
			this.pendingCommitsAffected = false;
			this.repoChangeCallback(commitsAffected);
		}, delay);
	}
}

/**
 * Resolve the real git directory when `<repo>/.git` is a gitdir pointer file (linked worktree or submodule).
 * Returns the normalised POSIX-style path, or NULL for normal `.git` directories.
 */
function resolveExternalGitDir(repo: string): string | null {
	try {
		const dotGitPath = path.join(repo, '.git');
		if (!fs.statSync(dotGitPath).isFile()) return null;
		const content = fs.readFileSync(dotGitPath, 'utf8');
		const match = content.match(/^gitdir:\s*(.+)$/m);
		if (match === null) return null;
		const rawTarget = match[1].trim();
		const resolved = path.isAbsolute(rawTarget) ? rawTarget : path.resolve(repo, rawTarget);
		return getPathFromStr(resolved);
	} catch (_) {
		return null;
	}
}

function resolveCommonGitDir(externalGitDir: string): string | null {
	try {
		const commonDirPath = path.join(externalGitDir, 'commondir');
		if (!fs.statSync(commonDirPath).isFile()) return null;
		const rawTarget = fs.readFileSync(commonDirPath, 'utf8').trim();
		if (rawTarget === '') return null;
		const resolved = getPathFromStr(path.isAbsolute(rawTarget) ? rawTarget : path.resolve(externalGitDir, rawTarget));
		const same = process.platform === 'win32'
			? resolved.toLowerCase() === externalGitDir.toLowerCase()
			: resolved === externalGitDir;
		return same ? null : resolved;
	} catch (_) {
		return null;
	}
}

function safeRealpathDiff(p: string): string | null {
	try {
		const resolved = getPathFromStr((fs.realpathSync.native ?? fs.realpathSync)(p));
		const same = process.platform === 'win32'
			? resolved.toLowerCase() === p.toLowerCase()
			: resolved === p;
		return same ? null : resolved;
	} catch (_) {
		return null;
	}
}

function matchPrefix(fullPath: string, primary: string | null, fallback: string | null): string | null {
	if (primary !== null && pathStartsWith(fullPath, primary + '/')) {
		return fullPath.substring(primary.length + 1);
	}
	if (fallback !== null && pathStartsWith(fullPath, fallback + '/')) {
		return fullPath.substring(fallback.length + 1);
	}
	return null;
}

function pathStartsWith(fullPath: string, prefix: string): boolean {
	return process.platform === 'win32'
		? fullPath.toLowerCase().startsWith(prefix.toLowerCase())
		: fullPath.startsWith(prefix);
}
