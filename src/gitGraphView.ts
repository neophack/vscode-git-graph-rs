import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

/**
 * Cache-busting version appended to the webview media URIs.
 * Must change whenever web/ sources change, so that already-open webviews
 * don't keep serving a stale cached out.min.js / out.min.css after an update.
 * Derived from the extension's own version (which every release bumps) plus the
 * package file's modification time: the local dev loop reinstalls builds without
 * bumping the version, and a version-only buster then serves the previous install's
 * webview bundle to the new extension host - exactly the stale-bundle disagreement
 * (a host and a webview disagreeing about a message field) that has produced
 * hard-to-reproduce webview errors before, so the buster must never be forgotten.
 */
let mediaCacheVersion: string | null = null;
function getMediaCacheVersion(extensionPath: string): string {
	const cached = mediaCacheVersion;
	if (cached !== null) return cached;
	let version: string;
	try {
		const packageJsonPath = path.join(extensionPath, 'package.json');
		// Every install rewrites package.json, so its mtime distinguishes same-version reinstalls
		version = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8')).version + '+' + fs.statSync(packageJsonPath).mtime.getTime();
	} catch (_) {
		version = String(Date.now()); // unreadable version: bust every session instead
	}
	mediaCacheVersion = version;
	return version;
}

import { AvatarManager } from './avatarManager';
import { describeCapabilities } from './backend';
import { hasEngineForPlatform } from './backend/addon';
import { BinaryCompareView } from './binaryCompareView';
import { getConfig } from './config';
import { CommitComparisonView } from './comparisonView';
import { promptAutoRefreshOnFirstUse } from './autoRefreshPrompt';
import { DataSource, GitCommitData, GitCommitDetailsData, GitConfigKey } from './dataSource';
import { ExtensionState } from './extensionState';
import { buildFetchRefspecs, changeShard, filterChangeStates, GERRIT_FETCH_WINDOW_FACTOR, limitChanges, limitChangeStates, nextGerritSampleWindow, parseChangeRef, selectDisplayedChangeStates } from './gerrit';
import { t } from './i18n';
import { Logger } from './logger';
import { buildPullRequestHeadRefspecs, findStalePullRequestRefs, parseGitRemoteVerbose, parseRemoteUrl, PullRequestDataSource, selectRemote } from './pullRequests';
import { RepoFileWatcher } from './repoFileWatcher';
import { RepoChangeEvent, RepoManager } from './repoManager';
import { CommitAuthor, ErrorInfo, GerritChangeState, LossWarning, GerritStatusFilter, GitConfigLocation, GitGraphViewConfig, GitGraphViewInitialState, GitGraphViewSnapshot, GitPushBranchMode, GitRepoSet, LoadGitGraphViewTo, PullRequestInfo, RequestGerritSetFetchRefs, RequestLoadCommits, RequestMessage, ResponseMessage, TabIconColourTheme } from './types';
import { UNCOMMITTED } from './utils/git';
import {
	archive,
	copyFilePathToClipboard,
	copyToClipboard,
	createPatch,
	createPullRequest,
	openExtensionSettings,
	openExternalUrl,
	openFile,
	resolveDiffFromHash,
	showErrorMessage,
	viewDiff,
	viewDiffWithWorkingFile,
	viewFileAtRevision,
	viewScm,
} from './utils/actions';
import { encodeJsonForInlineScript, getNonce } from './utils/format';
import { unableToFindGitMsg } from './utils/findGit';
import { getPathFromStr, isWindowFolder } from './utils/paths';
import { Disposable, toDisposable } from './utils/disposable';

/**
 * Whether the complete (remote-refs-included) response of `sendRemoteRefsFollowUp` differs from
 * the deferred (local-only) response already sent, and is therefore worth sending as a follow-up.
 *
 * Comparing only each commit's `remotes` labels (as this once did) misses two real differences:
 * a commit can differ at the same index without any `remotes` label changing (the local-only walk
 * and the complete walk can disagree on which commits fill a `maxCommits`-truncated window without
 * either window's visible commits gaining a label), and the branch dropdown's option list — driven
 * by `branches`, not by any commit's `remotes` — can gain remote-tracking branches whose tip commit
 * never entered the loaded window at all. Either case must still trigger the follow-up, or the
 * webview is left rendering the deferred, local-only data for the rest of the session.
 */
export function remoteRefsFollowUpChanged(deferred: GitCommitData, complete: GitCommitData): boolean {
	if (!stringArraysEqual(deferred.branches, complete.branches)) return true;
	if (deferred.commits.length !== complete.commits.length) return true;
	return complete.commits.some((commit, index) => {
		const previous = deferred.commits[index];
		return commit.hash !== previous.hash ||
			commit.remotes.length !== previous.remotes.length ||
			commit.remotes.some((remote, remoteIndex) => remote.name !== previous.remotes[remoteIndex].name || remote.remote !== previous.remotes[remoteIndex].remote);
	});
}

function stringArraysEqual(a: ReadonlyArray<string> | undefined, b: ReadonlyArray<string> | undefined): boolean {
	if (a === b) return true;
	if (a === undefined || b === undefined || a.length !== b.length) return false;
	return a.every((value, index) => value === b[index]);
}

/** The decision for one reading of the repository's uncommitted-change count. */
export type UncommittedReading =
	| { readonly send: number } // deliver this count to the view now
	| { readonly recheckAfterMs: number }; // deliver nothing yet: read the count again after this delay

/**
 * Decides when a reading of the "Uncommitted Changes" count may be delivered to the webview, so
 * the row never disappears and reappears on a momentary reading (a `git status` that failed or
 * raced a concurrent index write reports 0, not the real count - delivering that 0 removes the
 * rendered row, and the next refresh brings it straight back):
 *  - a positive count is delivered immediately, whatever the row currently shows: the row appears
 *    at once when the user starts editing, and a count-only change just updates its number;
 *  - a zero that would REMOVE the row is delivered only once it has been confirmed by re-reads
 *    spanning the confirm window (5 seconds), so a momentarily wrong zero can never land;
 *  - a failed reading (NULL) delivers nothing: the failure neither confirms nor denies anything,
 *    and the next refresh reads the status again.
 */
export class UncommittedCountStabiliser {
	/** The count the view last rendered (NULL => unknown: nothing was delivered since the last reset). */
	private renderedCount: number | null = null;
	/** When the current streak of zero readings started (NULL => the latest reading wasn't a zero). */
	private zeroSince: number | null = null;

	constructor(private readonly confirmWindowMs: number, private readonly recheckIntervalMs: number) {}

	/**
	 * Observe one reading of the count.
	 * @param count The reading (number of uncommitted changes), or NULL when it could not be read.
	 * @param now The time of the reading (epoch milliseconds).
	 * @returns Whether to deliver a count now, or re-read after a delay.
	 */
	public observe(count: number | null, now: number): UncommittedReading {
		if (count === null) return { recheckAfterMs: this.recheckIntervalMs };
		if (count > 0) {
			this.zeroSince = null;
			return { send: count };
		}
		if (this.renderedCount === null || this.renderedCount === 0) {
			// No row is rendered: delivering 0 changes nothing on screen, so there is nothing to stabilise
			return { send: 0 };
		}
		if (this.zeroSince === null) this.zeroSince = now;
		if (now - this.zeroSince < this.confirmWindowMs) return { recheckAfterMs: this.recheckIntervalMs };
		this.zeroSince = null;
		return { send: 0 };
	}

	/**
	 * Record the count a delivered response rendered in the view (call only after actually sending).
	 * @param count The delivered count.
	 */
	public delivered(count: number) {
		this.renderedCount = count;
		if (count > 0) this.zeroSince = null;
	}

	/** Forget what the view renders (the view switched repository or was reset). */
	public reset() {
		this.renderedCount = null;
		this.zeroSince = null;
	}
}

/**
 * The Global (User) Settings that the Settings Widget is allowed to write, and the validator of
 * each value. Requests naming a setting that isn't a key of this record are rejected, so a
 * compromised webview can't write arbitrary VS Code settings.
 */
const WRITABLE_GLOBAL_SETTINGS: { readonly [setting: string]: (value: any) => boolean } = {
	/* Commit Authors */
	'commitAuthors': isCommitAuthors,

	/* Graph & Display */
	'graph.style': isOneOf('rounded', 'angular'),
	'graph.rowHeight': isIntegerInRange(16, 48),
	'graph.fontSize': isIntegerInRange(8, 24),
	'date.type': isOneOf('Author Date', 'Commit Date'),
	'date.format': isOneOf('Date & Time', 'Date Only', 'ISO Date & Time', 'ISO Date Only', 'Relative'),
	'referenceLabels.combineLocalAndRemoteBranchLabels': isBoolean,
	'stickyHeader': isBoolean,
	'markdown': isBoolean,
	'mobileAdaptation': isBoolean,
	'commitDetailsView.fileListPathFilter': isBoolean,

	/* Commit Loading */
	'repository.commits.initialLoad': isIntegerInRange(1, 100000),
	'repository.commits.loadMore': isIntegerInRange(1, 100000),
	'repository.commits.loadMoreAutomatically': isBoolean,
	'repository.commits.order': isOneOf('date', 'author-date', 'topo'),
	'repository.commits.fetchAvatars': isBoolean,
	'repository.showUncommittedChanges': isBoolean,
	'repository.showUntrackedFiles': isBoolean,

	/* Remotes & Fetching */
	'repository.fetchAndPrune': isBoolean,
	'repository.fetchAndPruneTags': isBoolean,
	'repository.trackRemoteTags': isBoolean,
	'repository.showRemoteBranches': isBoolean,
	'repository.showRemoteHeads': isBoolean,

	/* Review Integration */
	'pullRequests.enabled': isBoolean,

	/* Repository Watching & Safety */
	'repository.autoRefresh': isBoolean,
	'confirmDataLoss': isBoolean,

	/* Logging */
	'enableLog': isBoolean
};

function isBoolean(value: any) {
	return typeof value === 'boolean';
}

function isOneOf(...allowed: string[]) {
	return (value: any) => typeof value === 'string' && allowed.includes(value);
}

function isIntegerInRange(min: number, max: number) {
	return (value: any) => typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

/** The most author identities the `git-graph-rs.commitAuthors` setting accepts. */
const MAX_COMMIT_AUTHORS = 50;

/**
 * Validate a value for the `git-graph-rs.commitAuthors` Extension Setting: an array of at most
 * MAX_COMMIT_AUTHORS `{ name, email }` entries with non-empty trimmed strings. Exported for tests.
 */
export function isCommitAuthors(value: any) {
	return Array.isArray(value) && value.length <= MAX_COMMIT_AUTHORS && value.every((author: any) =>
		typeof author === 'object' && author !== null &&
		typeof author.name === 'string' && author.name.trim() !== '' &&
		typeof author.email === 'string' && author.email.trim() !== ''
	);
}

/**
 * The author identity the global Git configuration should hold after the identity list was
 * saved: NULL when the identity already configured there matches the list (nothing to write),
 * otherwise the FIRST identity - the default global author, which repositories without their
 * own selection follow. Exported for tests.
 * @param authors The saved author identities.
 * @param globalUser The identity currently in the global Git configuration (NULL => not set).
 */
export function resolveGlobalAuthorAfterSave(authors: ReadonlyArray<CommitAuthor>, globalUser: { name: string | null, email: string | null }): CommitAuthor | null {
	if (authors.length === 0) return null;
	return authors.some((author) => author.name === globalUser.name && author.email === globalUser.email)
		? null
		: authors[0];
}

/**
 * What may be done to the global Git identity when a non-empty identity list was saved. The
 * list governs the global author, but only over identities Git Graph wrote itself: an identity
 * the user configured outside of Git Graph is never silently overwritten - it first asks.
 * Exported for tests.
 * @param authors The saved author identities.
 * @param globalUser The identity currently in the global Git configuration (NULL => not set).
 * @param owned The identity Git Graph last wrote to the global configuration (NULL when it never did).
 */
export function resolveGlobalAuthorWriteAction(authors: ReadonlyArray<CommitAuthor>, globalUser: { name: string | null, email: string | null }, owned: { name: string, email: string } | null): { action: 'none' | 'write' | 'confirmOverwrite', author: CommitAuthor | null } {
	const author = resolveGlobalAuthorAfterSave(authors, globalUser);
	if (author === null) return { action: 'none', author: null };
	if (globalUser.name === null && globalUser.email === null) return { action: 'write', author: author };
	const ownsCurrent = owned !== null && owned.name === globalUser.name && owned.email === globalUser.email;
	return { action: ownsCurrent ? 'write' : 'confirmOverwrite', author: author };
}

/**
 * What may be done to the global Git identity when the identity list is emptied. Deleting an
 * identity FROM the list is the act of removing it, so an identity the list held (the widget
 * seeds the list from the global identity, and users manage their identities through it) is
 * cleared as part of that act. What must never go silently is an identity that has nothing to
 * do with the list: one the user configured outside of Git Graph, which never appeared in it,
 * and which Git Graph did not write either - that one first asks. Exported for tests.
 * @param globalUser The identity currently in the global Git configuration (NULL => not set).
 * @param owned The identity Git Graph last wrote to the global configuration (NULL when it never did).
 * @param previousAuthors The identities the list held before the emptying save.
 */
export function resolveGlobalAuthorClearAction(globalUser: { name: string | null, email: string | null } | null, owned: { name: string, email: string } | null, previousAuthors: ReadonlyArray<CommitAuthor>): 'none' | 'clear' | 'confirmClear' {
	if (globalUser === null || (globalUser.name === null && globalUser.email === null)) return 'none';
	const governed = previousAuthors.some((author) => author.name === globalUser.name && author.email === globalUser.email);
	if (governed) return 'clear';
	const ownsCurrent = owned !== null && owned.name === globalUser.name && owned.email === globalUser.email;
	return ownsCurrent ? 'clear' : 'confirmClear';
}

/** Render a global author identity for a confirmation message ("Name <email>"). */
function formatGlobalAuthor(user: { name: string | null, email: string | null }) {
	return (user.name ?? '?') + ' <' + (user.email ?? '?') + '>';
}

/** The cached (unfiltered) Gerrit data of a repository. */
interface GerritCacheEntry {
	states: GerritChangeState[];
	patchsets: Map<number, number[]>;
	/** The fetch limit this entry was fetched under (the changes themselves over-sample it adaptively - see `GERRIT_FETCH_WINDOW_FACTOR` / `nextGerritSampleWindow`): a request under a different limit re-fetches. */
	fetchLimit: number;
}

/**
 * Manages the Git Graph View.
 */
export class GitGraphView extends Disposable {
	public static currentPanel: GitGraphView | undefined;
	/**
	 * Automation hooks (owned by the automation server). STATIC, not per-instance: the view can
	 * be disposed and recreated (e.g. a comparison view taking over the singleton panel slot in
	 * tests), and the server — which may start before any view exists — must keep observing the
	 * replacement without re-subscribing.
	 */
	private static automationTap: ((msg: ResponseMessage) => void) | null = null;
	private static automationShimListener: ((result: unknown) => void) | null = null;

	private readonly panel: vscode.WebviewPanel;
	private readonly extensionPath: string;
	private readonly avatarManager: AvatarManager;
	private readonly dataSource: DataSource;
	private readonly extensionState: ExtensionState;
	private readonly repoFileWatcher: RepoFileWatcher;
	private readonly repoManager: RepoManager;
	private readonly logger: Logger;
	private isGraphViewLoaded: boolean = false;
	private isPanelVisible: boolean = true;
	private currentRepo: string | null = null;
	private automationShimJs: string | null | undefined = undefined;
	private loadViewTo: LoadGitGraphViewTo = null; // Is used by the next call to getHtmlForWebview, and is then reset to null
	private restoredSnapshot: GitGraphViewSnapshot | null = null; // Is used by the next call to getHtmlForWebview, and is then reset to null
	private pendingReposEvent: RepoChangeEvent | null = null; // A repo-set change that arrived while the panel was hidden, replayed on the next show

	private loadRepoInfoRefreshId: number = 0;
	private loadCommitsRefreshId: number = 0;
	private loadConfigRefreshId: number = 0;

	/**
	 * Whether the webview is currently RENDERING a commit list (set once a `loadCommits` response
	 * with commits has been sent, reset when the view switches to a different repository). The
	 * remote-tracking refs are deferred (see `deferRemoteRefs`) only while this is FALSE: a stripped
	 * intermediate response is a win when the view is empty (the local-only walk paints first while
	 * the complete ref scan runs), but on a refresh of an already-rendered view it is a pure
	 * regression - the remote branch pills (and any commits reachable only from remote refs) would
	 * visibly vanish from the rendered graph until the follow-up response restored them a moment
	 * later, so every watcher refresh (e.g. each file save) flickered the view.
	 */
	/** Repository whose commits the webview is currently rendering (NULL while empty). Keyed by repo path so switching repos never races between loadRepoInfo and loadCommits. */
	private viewCommitsRepo: string | null = null;

	/**
	 * The interface language of the configuration last delivered to the webview (embedded in the
	 * generated HTML, or sent with a `configChanged` message). A language change is the one
	 * setting a live `configChanged` message cannot apply - every rendered label would have to be
	 * swapped - so it falls back to regenerating the page.
	 */
	private lastSentInterfaceLanguage: string | null = null;

	/**
	 * The background change poll: the repository's signature (the resolved hash of HEAD, and the
	 * names and hashes of every branch, tag, remote-tracking ref and stash) is compared against the
	 * last observation, so a change the file watcher missed (watcher events can be dropped by the
	 * platform, e.g. on network or synced filesystems) still refreshes the view promptly. The
	 * interval is a few seconds: a commit made outside this extension must appear on the graph
	 * without a noticeable wait, and the signature read is a cheap in-process ref scan. The
	 * signature carries the ref HASHES (not just the names `getRepoInfo` returns): a new commit on
	 * an existing branch changes no name, so a name-only signature would never notice it.
	 */
	private static readonly BACKGROUND_POLL_INTERVAL_MS = 5000;
	/** Slower poll interval while the panel is hidden, reducing idle work across multiple VS Code windows. */
	private static readonly BACKGROUND_POLL_HIDDEN_INTERVAL_MS = 30000;
	/** How long a hidden panel stays warm before its commit cache and native repo handle are reclaimed. */
	private static readonly HIDDEN_IDLE_RECLAIM_MS = 30000;
	/** How long a Git Graph tab may be shown without a live view before it is treated as left behind by an Extension Host restart. */
	private static readonly ORPHANED_TAB_GRACE_MS = 1500;
	/**
	 * How long after activation no Git Graph tab is treated as left behind: on a window reload VS Code
	 * only hands the restored tab to the serializer once activation has finished, and on a busy
	 * startup that round trip can outlast ORPHANED_TAB_GRACE_MS.
	 */
	private static readonly ORPHANED_TAB_STARTUP_GRACE_MS = 5000;
	private backgroundRefreshTimer: NodeJS.Timeout | null = null;
	/** Reclaims commit cache and native repo handle after the panel has been hidden for HIDDEN_IDLE_RECLAIM_MS. */
	private hiddenIdleTimer: NodeJS.Timeout | null = null;
	/** Prevents overlapping background poll ticks on slow repositories. */
	private backgroundCheckInFlight: boolean = false;
	/** The last repository signature the background poll observed (NULL => record a baseline first). */
	private lastRepoSignature: string | null = null;
	/** Per-repository promise chain serialising mutating Git actions so concurrent writes never race on `.git/index.lock` or `.git/HEAD.lock`. */
	private readonly repoMutationChains: Map<string, Promise<void>> = new Map();

	/**
	 * Gates the "Uncommitted Changes" count delivered to the webview (see
	 * `UncommittedCountStabiliser`): the row must never vanish on a momentary reading, and a
	 * genuine zero only removes it once confirmed across a 5 second window of re-checks.
	 */
	private static readonly UNCOMMITTED_ZERO_CONFIRM_MS = 5000;
	private static readonly UNCOMMITTED_RECHECK_MS = 1000;
	private readonly uncommittedStabiliser = new UncommittedCountStabiliser(GitGraphView.UNCOMMITTED_ZERO_CONFIRM_MS, GitGraphView.UNCOMMITTED_RECHECK_MS);

	private readonly pullRequests: PullRequestDataSource = new PullRequestDataSource();

	/**
	 * Cache of recently loaded commit data, keyed by the full request signature. getCommits
	 * dominates the load time on large repositories (multiple Git spawns), and many consecutive
	 * requests are identical (filter toggles back and forth): those are
	 * served from the cache instead of re-running Git. In-flight promises are cached too, so
	 * concurrent identical requests share a single Git run. Invalidated whenever the
	 * RepoFileWatcher observes a change in the repository, bypassed by forced refreshes.
	 */
	private readonly commitCache: Map<string, Promise<GitCommitData>> = new Map();
	private readonly commitCacheSizes: Map<string, number> = new Map();
	private static readonly COMMIT_CACHE_LIMIT = 3;
	/** Total commit objects kept across all cached pages in this window before evicting older entries. */
	private static readonly COMMIT_CACHE_MAX_COMMITS = 3000;

	/**
	 * The cached Gerrit change data of each repository (UNFILTERED, so switching the status filter
	 * re-renders instantly). Rebuilt from the locally fetched change refs without any network
	 * access, and only refreshed from the remote by `fetchGerritChanges` for a repository the user
	 * explicitly asked to fetch (the Fetch button, enabling the integration, or changing its fetch
	 * settings) — a plain view load or a hard refresh never touches the network.
	 */
	private readonly gerritCache: Map<string, GerritCacheEntry> = new Map();
	/** The Gerrit fetch currently in progress per repository, so concurrent loads share one fetch. */
	private readonly gerritFetches: Map<string, Promise<GerritCacheEntry | null>> = new Map();
	/** Repositories whose cached Gerrit data must be re-fetched from the remote on the next load. */
	private readonly gerritStaleRepos: Set<string> = new Set();
	/** Incremented whenever the Gerrit fetch settings change, so stale in-flight fetches don't repopulate the cache. */
	private gerritCacheGeneration: number = 0;
	/**
	 * Commands whose handlers can modify the repository (its HEAD, refs, stash, index, working tree
	 * or Git config). They run with the RepoFileWatcher muted, so the watcher-based commit cache
	 * invalidation never fires for changes the Git Graph View makes itself: these commands must
	 * invalidate the cache directly (see `respondToMessage`), otherwise the `loadCommits` request of
	 * the webview's post-action refresh is served pre-action data - e.g. a stale HEAD after a
	 * checkout, leaving the current-position marker on the previously checked-out commit.
	 */
	private static readonly REPO_MUTATING_COMMANDS: ReadonlySet<string> = new Set([
		'abortOperation', 'addRemote', 'addTag', 'applyStash', 'branchFromStash', 'checkoutBranch', 'checkoutCommit', 'cherrypickCommit',
		'cleanUntrackedFiles', 'clearStashes', 'commitFixup', 'commitSquash', 'continueOperation', 'createBranch', 'createPullRequest', 'deleteBranch', 'deleteRemote', 'deleteRemoteBranch',
		'deleteTag', 'deleteUserDetails', 'dropCommit', 'dropStash', 'editRemote', 'editUserDetails', 'fetch', 'fetchIntoLocalBranch', 'fetchPullRequest', 'gerritSetFetchRefs', 'merge',
		'popStash', 'pruneRemote', 'pullBranch', 'pushAllTags', 'pushBranch', 'pushStash', 'pushTag', 'rebase', 'renameBranch',
		'resetFileToRevision', 'resetToCommit', 'revertCommit', 'editCommitMessage', 'skipOperation', 'stageAndCommit', 'undoLastCommit', 'updateSubmodules',
		'submoduleUpdate', 'submoduleSync', 'submoduleAdd', 'submoduleDeinit', 'submoduleRemove',
		'worktreeAdd', 'worktreeLock', 'worktreeUnlock', 'worktreeRemove', 'worktreePrune'
	]);

	/**
	 * If a Git Graph View already exists, show and update it. Otherwise, create a Git Graph View.
	 * @param extensionPath The absolute file path of the directory containing the extension.
	 * @param dataSource The Git Graph DataSource instance.
	 * @param extensionState The Git Graph ExtensionState instance.
	 * @param avatarManager The Git Graph AvatarManager instance.
	 * @param repoManager The Git Graph RepoManager instance.
	 * @param logger The Git Graph Logger instance.
	 * @param loadViewTo What to load the view to.
	 */
	public static createOrShow(extensionPath: string, dataSource: DataSource, extensionState: ExtensionState, avatarManager: AvatarManager, repoManager: RepoManager, logger: Logger, loadViewTo: LoadGitGraphViewTo) {
		const column = vscode.window.activeTextEditor ? vscode.window.activeTextEditor.viewColumn : undefined;

		if (GitGraphView.currentPanel) {
			// If Git Graph panel already exists
			if (GitGraphView.currentPanel.isPanelVisible) {
				// If the Git Graph panel is visible
				if (loadViewTo !== null) {
					GitGraphView.currentPanel.respondLoadRepos(repoManager.getRepos(), loadViewTo);
				}
			} else if (loadViewTo !== null) {
				// If the Git Graph panel is not visible, preserve an existing loadViewTo if caller passed null
				GitGraphView.currentPanel.loadViewTo = loadViewTo;
			}
			GitGraphView.currentPanel.panel.reveal(column);
		} else {
			// If Git Graph panel doesn't already exist
			GitGraphView.currentPanel = new GitGraphView(extensionPath, dataSource, extensionState, avatarManager, repoManager, logger, loadViewTo, column);
		}
	}

	/**
	 * Re-attach a Git Graph View to a Webview Panel VS Code revives through the serializer (a
	 * window reload restoring the open Git Graph tab). An Extension Host restart doesn't go through
	 * here: see watchForOrphanedTabs.
	 * @param panel The revived Webview Panel handed over by VS Code.
	 */
	public static restore(panel: vscode.WebviewPanel, extensionPath: string, dataSource: DataSource, extensionState: ExtensionState, avatarManager: AvatarManager, repoManager: RepoManager, logger: Logger) {
		if (GitGraphView.currentPanel) {
			// A view is already open: a second one can't share the singleton state.
			panel.dispose();
			return;
		}
		panel.webview.options = {
			enableScripts: true,
			localResourceRoots: [vscode.Uri.file(path.join(extensionPath, 'media'))]
		};
		GitGraphView.currentPanel = new GitGraphView(extensionPath, dataSource, extensionState, avatarManager, repoManager, logger, null, panel.viewColumn, panel);
	}

	/**
	 * Replace the Git Graph tabs an Extension Host restart (manual, or after an extension install /
	 * update) leaves behind. VS Code keeps such a tab open with its old page but never hands it to
	 * the serializer (only a window reload does), so nothing on the extension side answers its
	 * messages and it sits on "Loading..." forever. A Git Graph tab that is shown while no live
	 * view backs it gets a fresh view opened NEXT to it and only then the dead tab closed, so the
	 * replacement takes over the dead tab's position in the tab bar (the same order claude-code's
	 * lost-tab replacement uses) instead of the tab visibly closing and a new one appearing at the
	 * end of the bar.
	 * @param extensionPath The absolute file path of the directory containing the extension.
	 * @param dataSource The Git Graph DataSource instance.
	 * @param extensionState The Git Graph ExtensionState instance.
	 * @param avatarManager The Git Graph AvatarManager instance.
	 * @param repoManager The Git Graph RepoManager instance.
	 * @param logger The Git Graph Logger instance.
	 * @returns A disposable that stops watching.
	 */
	public static watchForOrphanedTabs(extensionPath: string, dataSource: DataSource, extensionState: ExtensionState, avatarManager: AvatarManager, repoManager: RepoManager, logger: Logger): vscode.Disposable {
		const tabGroups = (vscode.window as any).tabGroups;
		if (tabGroups === undefined || typeof tabGroups.onDidChangeTabs !== 'function') {
			return { dispose: () => { } }; // The Tab API is unavailable (VS Code < 1.67)
		}
		const isGitGraphTab = (tab: any) => tab !== undefined && tab.input !== undefined && typeof tab.input.viewType === 'string'
			&& (tab.input.viewType === 'git-graph-rs' || tab.input.viewType.endsWith('-git-graph-rs'));

		let timer: NodeJS.Timeout | null = null;
		let disposed = false;
		let inFlight = false;
		// The live view's own tab, remembered while its panel is shown: a hidden panel can still be its
		// group's active tab (maximized panel, hidden editor area), so visibility alone can't tell it
		// apart from a dead tab
		let liveTab: any = null;
		const check = async () => {
			timer = null;
			if (disposed || inFlight) return;
			inFlight = true;
			try {
				const groups = tabGroups.all as any[];
				const current = GitGraphView.currentPanel;
				if (current !== undefined && current.panel.visible) {
					const liveGroup = groups.find((group) => group.viewColumn === current.panel.viewColumn);
					if (liveGroup !== undefined && isGitGraphTab(liveGroup.activeTab)) liveTab = liveGroup.activeTab;
				}
				const numGitGraphTabs = groups.reduce((num, group) => num + (group.tabs as any[]).filter(isGitGraphTab).length, 0);

				for (const group of groups) {
					if (disposed) return;
					const tab = group.activeTab;
					if (!isGitGraphTab(tab)) continue;
					const view = GitGraphView.currentPanel;

					if (view !== undefined) {
						// The live view's own tab, or the only Git Graph tab there is (which then must be it).
						// If `liveTab` has not yet been captured (panel became hidden before the first check),
						// also spare the active tab in the live panel's viewColumn so we never close the live view.
						if (tab === liveTab || numGitGraphTabs <= 1 || (liveTab === null && group.viewColumn === view.panel.viewColumn)) continue;
						// Another live view already exists elsewhere: the dead tab was only a duplicate.
						// Close it — the live view stays where it is, nothing is reopened in its place.
						logger.log('Closing a duplicate Git Graph tab left behind by an Extension Host restart');
						try {
							await tabGroups.close(tab, true);
						} catch (_) { /* the tab is already gone */ }
						continue;
					}

					// The tab was left behind by an Extension Host restart. Open the replacement FIRST,
					// while the dead tab still holds its place in the tab bar, and close the dead tab
					// LAST: the new panel opens beside its group's active editor — the dead tab — and
					// slides into its index as it closes, so the tab bar reads as one tab refreshing
					// in place rather than a tab closing and a new one appearing elsewhere.
					// Reopen where the old page was (repository, path filter, scroll position, widgets),
					// with every bit of data loaded afresh from this Extension Host
					logger.log('Refreshing a Git Graph tab left behind by an Extension Host restart in place');
					GitGraphView.currentPanel = new GitGraphView(extensionPath, dataSource, extensionState, avatarManager, repoManager, logger, null, { viewColumn: group.viewColumn, preserveFocus: !group.isActive }, undefined, extensionState.getViewSnapshot());
					try {
						await tabGroups.close(tab, true);
					} catch (_) { /* the dead tab is already gone: the replacement is up either way */ }
				}
			} finally {
				inFlight = false;
			}
		};
		// Debounced: a tab is only judged once it has been shown for a while, so a tab VS Code is
		// reviving through the serializer (window reload, or a background tab shown for the first
		// time) is attached to its live view first and left alone. Tab events during startup can't
		// cut the startup grace short.
		const startupGraceEnd = Date.now() + GitGraphView.ORPHANED_TAB_STARTUP_GRACE_MS;
		const schedule = () => {
			if (disposed) return;
			if (timer !== null) clearTimeout(timer);
			timer = setTimeout(() => void check(), Math.max(GitGraphView.ORPHANED_TAB_GRACE_MS, startupGraceEnd - Date.now()));
		};
		schedule();
		const subscription = tabGroups.onDidChangeTabs(schedule);
		return {
			dispose: () => {
				disposed = true;
				subscription.dispose();
				if (timer !== null) {
					clearTimeout(timer);
					timer = null;
				}
			}
		};
	}

	/**
	 * Creates a Git Graph View.
	 * @param extensionPath The absolute file path of the directory containing the extension.
	 * @param dataSource The Git Graph DataSource instance.
	 * @param extensionState The Git Graph ExtensionState instance.
	 * @param avatarManager The Git Graph AvatarManager instance.
	 * @param repoManager The Git Graph RepoManager instance.
	 * @param logger The Git Graph Logger instance.
	 * @param loadViewTo What to load the view to.
	 * @param column The column the view should be loaded in.
	 * @param existingPanel A revived Webview Panel to attach to, instead of creating a new one.
	 * @param restoredSnapshot The view state the page should reopen on (see GitGraphViewSnapshot).
	 */
	private constructor(extensionPath: string, dataSource: DataSource, extensionState: ExtensionState, avatarManager: AvatarManager, repoManager: RepoManager, logger: Logger, loadViewTo: LoadGitGraphViewTo, column: vscode.ViewColumn | { viewColumn: vscode.ViewColumn, preserveFocus: boolean } | undefined, existingPanel?: vscode.WebviewPanel, restoredSnapshot: GitGraphViewSnapshot | null = null) {
		super();
		this.extensionPath = extensionPath;
		this.avatarManager = avatarManager;
		this.dataSource = dataSource;
		this.extensionState = extensionState;
		this.repoManager = repoManager;
		this.logger = logger;
		this.loadViewTo = loadViewTo;
		this.restoredSnapshot = restoredSnapshot;

		const config = getConfig();
		this.panel = existingPanel || vscode.window.createWebviewPanel('git-graph-rs', 'Git Graph RS', column || vscode.ViewColumn.One, {
			enableScripts: true,
			localResourceRoots: [vscode.Uri.file(path.join(extensionPath, 'media'))],
			retainContextWhenHidden: config.retainContextWhenHidden
		});
		this.panel.iconPath = config.tabIconColourTheme === TabIconColourTheme.Colour
			? this.getResourcesUri('git-graph-rs-webview-icon.svg')
			: {
				light: this.getResourcesUri('git-graph-rs-webview-icon-light.svg'),
				dark: this.getResourcesUri('git-graph-rs-webview-icon-dark.svg')
			};


		this.registerDisposables(
			// Dispose Git Graph View resources when disposed
			toDisposable(() => {
				GitGraphView.currentPanel = undefined;
				this.repoFileWatcher.stop();
				if (this.backgroundRefreshTimer !== null) {
					clearInterval(this.backgroundRefreshTimer);
					this.backgroundRefreshTimer = null;
				}
				if (this.hiddenIdleTimer !== null) {
					clearTimeout(this.hiddenIdleTimer);
					this.hiddenIdleTimer = null;
				}
				this.clearCommitCache();
				if (this.currentRepo !== null && typeof this.dataSource.closeRepository === 'function') {
					this.dataSource.closeRepository(this.currentRepo);
				}
				this.gerritCache.clear();
				this.gerritFetches.clear();
				this.gerritStaleRepos.clear();
				this.pendingReposEvent = null;
			}),

			// Dispose this Git Graph View when the Webview Panel is disposed
			this.panel.onDidDispose(() => this.dispose()),

			// Register a callback that is called when the view is shown or hidden
			this.panel.onDidChangeViewState(() => {
				if (this.panel.visible !== this.isPanelVisible) {
					if (this.panel.visible) {
						if (this.pendingReposEvent !== null) {
							// A repository was added or removed while the view was hidden: the
							// soft refresh below only reloads the current repo's commits, it never
							// conveys the new (or gone) repo set to the webview — replay the
							// deferred event now that the view is visible again.
							const event = this.pendingReposEvent;
							this.pendingReposEvent = null;
							this.handleReposChange(event);
						} else if (this.isGraphViewLoaded && this.loadViewTo === null) {
							// The webview is already rendered: refresh its data in place instead of
							// regenerating the HTML, which would reload the page and re-render the
							// entire graph from scratch (a blank flash on every tab switch). The
							// webview's soft refresh keeps the rendered commits: the extension's
							// commit cache serves them without rescanning when nothing changed while
							// the view was hidden, and freshly - the watcher or the background poll
							// below invalidated the cache - when something did.
							// With `repository.autoRefresh` disabled the shown page is left as it was:
							// nothing invalidates the commit cache without the watcher and the poll,
							// so the soft refresh would redraw the old commits under a freshly read
							// branch list. The graph then refreshes when the user presses Refresh.
							if (getConfig().autoRefresh) {
								this.sendMessage({ command: 'refresh' });
							}
						} else {
							// The page isn't rendered yet, or a "load view to" request (e.g. Show
							// File History) was made while the panel was hidden: regenerate the
							// page. A loadViewTo stashed for "the next call to getHtmlForWebview"
							// would otherwise never be consumed here (a soft refresh doesn't apply
							// it), silently dropping the requested repository and path filter.
							this.update();
						}
					}
					// Losing visibility tears nothing down. A hidden tab - or one in an inactive
					// editor group, still on screen - is exactly when commits are made from another
					// tab's Source Control or a terminal: the file watcher and the background poll
					// stay armed so those changes still invalidate the commit cache, and the soft
					// refresh above serves the invalidated cache fresh on the next show.
					this.isPanelVisible = this.panel.visible;
					this.rescheduleBackgroundPoll();
					this.updateHiddenIdleReclaim();
				}
			}),

			// Subscribe to events triggered when a repository is added or deleted from Git Graph
			repoManager.onDidChangeRepos((event) => {
				if (!this.panel.visible) {
					// Only the latest event matters (each carries the full repo set): keep it for
					// the onDidChangeViewState handler above to replay on the next show.
					this.pendingReposEvent = event;
					return;
				}
				this.handleReposChange(event);
			}),

			// Subscribe to events triggered when an avatar is available
			avatarManager.onAvatar((event) => {
				this.sendMessage({
					command: 'fetchAvatar',
					email: event.email,
					image: event.image
				});
			}),

			// Respond to messages sent from the Webview
			this.panel.webview.onDidReceiveMessage((msg) => this.onDidReceiveWebviewMessage(msg)),

			// Dispose the Webview Panel when disposed
			this.panel,

			// Update the Git Graph View when the configuration changes
			vscode.workspace.onDidChangeConfiguration((e) => {
				if (e.affectsConfiguration('git-graph-rs')) {
					const config = getConfig();
					// Cached commit data also depends on settings that aren't part of the cache key
					// (e.g. showCommitsOnlyReferencedByTags, showRemoteHeads): the webview re-requests
					// with an identical key, so drop the cache to avoid serving stale commits
					this.clearCommitCache();
					// The Gerrit fetch settings (remote, fetch limit) may have changed: drop the
					// cached change data so it is re-derived under the new settings
					this.clearGerritCaches();
					// Apply the watching policy live: disabling autoRefresh releases every file
					// watcher (the background poll stands down on its next tick), enabling it
					// restarts the watching of the repository open in the view.
					if (!config.autoRefresh) {
						this.repoFileWatcher.stop();
					} else if (this.repoFileWatcher.getRepo() === null && this.currentRepo !== null) {
						this.repoFileWatcher.start(this.currentRepo);
					}
					this.panel.iconPath = config.tabIconColourTheme === TabIconColourTheme.Colour
						? this.getResourcesUri('git-graph-rs-webview-icon.svg')
						: {
							light: this.getResourcesUri('git-graph-rs-webview-icon-light.svg'),
							dark: this.getResourcesUri('git-graph-rs-webview-icon-dark.svg')
						};
					if (config.interfaceLanguage !== this.lastSentInterfaceLanguage || !this.isGraphViewLoaded || (!this.panel.visible && !config.retainContextWhenHidden)) {
						// Regenerate the page: a language change replaces every rendered label
						// (the one setting a live update cannot apply) - and when there is no
						// live page to accept a runtime update (a hidden webview may have been
						// destroyed), regenerating now costs nothing while unseen
						this.update();
					} else {
						// Apply the settings live: the page keeps its rendered commits, scroll
						// position and open Commit Details View
						this.sendMessage({
							command: 'configChanged',
							config: this.getWebviewConfig(config)
						});
						this.lastSentInterfaceLanguage = config.interfaceLanguage;
					}
				}
			})
		);

		// Instantiate a RepoFileWatcher that watches for file changes in the repository currently open in the Git Graph View
		this.repoFileWatcher = new RepoFileWatcher(logger, (commitsAffected) => {
			if (commitsAffected) {
				// A ref, HEAD or the Git config changed on disk: any cached commit data is now stale.
				// The invalidation must not depend on visibility: a commit made while the view is a
				// hidden or inactive tab still clears the cache, so the soft refresh of the next
				// show serves fresh data instead of the pre-commit snapshot.
				this.clearCommitCache();
				// The change is being handled here, so the background poll must re-record its
				// baseline instead of detecting the same change again on its next tick
				this.lastRepoSignature = null;
			}
			// A working-tree-only change leaves the commit cache valid: the refresh is served
			// from it in one response, and only the "Uncommitted Changes" count is recomputed.
			// Sent whatever the visibility: a hidden-but-retained page (retainContextWhenHidden,
			// the default) processes it and stays current, while a destroyed page drops it and
			// the next show's soft refresh serves the already-invalidated cache fresh.
			this.sendMessage({ command: 'refresh' });
		}, () => {
			// The repository's Git config changed externally: release the engine's warm handle
			// (which froze `.git/config` at open time) and drop the cached config data.
			const watchedRepo = this.repoFileWatcher.getRepo();
			if (watchedRepo !== null) {
				this.dataSource.closeRepository(watchedRepo);
			}
		});

		// Poll the repository for changes the file watcher may have missed
		this.rescheduleBackgroundPoll();

		// First-use choice for the watching behaviour (issue #25): ask once per installation when
		// the user first opens a Git Graph View. The config-change handler registered above
		// applies the answer live (the repo-level watcher here, the RepoManager's folder
		// watchers), whichever way the user answers.
		void promptAutoRefreshOnFirstUse(this.extensionState, this.logger);

		// Render the content of the Webview
		this.update();

		this.logger.log('Created Git Graph View' + (loadViewTo !== null ? ' (active repo: ' + loadViewTo.repo + ')' : ''));
	}

	/* ---------- Automation hooks (the automation server is their only consumer) ---------- */

	/** Snapshot of the view state for the automation server (gg.status / gg.query repos). */
	public automationState(): { viewLoaded: boolean; currentRepo: string | null; repos: string[] } {
		return {
			viewLoaded: this.isGraphViewLoaded,
			currentRepo: this.currentRepo,
			repos: Object.keys(this.repoManager.getRepos())
		};
	}

	/** Inject a request as if the webview had sent it (request-mode automation runs). */
	public runAutomationRequest(message: RequestMessage): void {
		void this.respondToMessage(message);
	}

	/**
	 * Release the engine's handle (and cached config) of a repository on the automation server's
	 * behalf. The engine keeps one warm handle per path for the whole session and its pack reads
	 * are memory-mapped, so a repository about to be deleted on disk (the suite runner's fixture
	 * reseed) must let go of the handle first — on Windows an active mapping makes every file it
	 * covers undeletable, which would otherwise fail the reseed's removal with EPERM.
	 */
	public automationCloseRepository(repo: string): void {
		this.dataSource.closeRepository(repo);
	}

	/** Send a page-level message to the automation shim (never a ResponseMessage). */
	public postAutomationMessage(message: unknown): void {
		if (!this.isDisposed()) {
			void this.panel.webview.postMessage(message);
		}
	}

	/** Observe every ResponseMessage leaving for the webview (timing tap). NULL clears. */
	public static setAutomationTap(tap: ((msg: ResponseMessage) => void) | null): void {
		GitGraphView.automationTap = tap;
	}

	/** Observe automation shim results posted from the page. NULL clears. */
	public static setAutomationShimListener(listener: ((result: unknown) => void) | null): void {
		GitGraphView.automationShimListener = listener;
	}

	/**
	 * The automation shim source, inlined into the page (with its CSP nonce) so it needs no
	 * change to the Content-Security-Policy sources. Cached per instance; empty on read failure.
	 */
	private getAutomationShimScript(): string {
		if (this.automationShimJs === undefined) {
			try {
				this.automationShimJs = fs.readFileSync(path.join(this.extensionPath, 'resources', 'automation', 'shim.js'), 'utf8');
			} catch (error) {
				this.automationShimJs = null;
				// ENOENT => the default (no-automation) build: the shim simply is not injected.
				if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
					this.logger.logError('Unable to read the automation shim: ' + (error instanceof Error ? error.message : String(error)));
				}
			}
		}
		return this.automationShimJs ?? '';
	}

	private onDidReceiveWebviewMessage(msg: unknown): void {
		// Results from the in-page automation shim are not RequestMessages: route them to the
		// server and keep them away from the message handler's command switch.
		if (typeof msg === 'object' && msg !== null
			&& (msg as { __ggAutomationResult?: unknown }).__ggAutomationResult !== undefined) {
			if (GitGraphView.automationShimListener !== null) {
				try {
					GitGraphView.automationShimListener((msg as { __ggAutomationResult: unknown }).__ggAutomationResult);
				} catch (_) { /* the listener must never break message handling */ }
			}
			return;
		}
		void this.respondToMessage(msg as RequestMessage);
	}

	/**
	 * Respond to a message sent from the front-end.
	 * @param msg The message that was received.
	 */
	private async respondToMessage(msg: RequestMessage) {
		if (!msg || typeof msg !== 'object' || typeof msg.command !== 'string') return;
		const isKnownRepoPath = (p: string) => this.repoManager.isKnownRepo(p) || this.repoManager.isKnownRepo(getPathFromStr(p));
		if ('repo' in msg && typeof (msg as { repo?: unknown }).repo === 'string' && !isKnownRepoPath((msg as { repo: string }).repo)) {
			// Drop requests targeting repositories no longer registered with RepoManager
			// (e.g. removed/ignored while the webview still held a stale reference).
			this.logger.log('Dropped "' + msg.command + '" message for unknown repo: ' + (msg as { repo: string }).repo);
			return;
		}
		if (typeof (msg as { targetRepo?: unknown }).targetRepo === 'string') {
			const targetRepo = (msg as { targetRepo: string }).targetRepo;
			const parentRepo = 'repo' in msg && typeof (msg as { repo?: unknown }).repo === 'string'
				? (msg as { repo: string }).repo
				: null;
			const insideParent = parentRepo !== null && isKnownRepoPath(parentRepo) && (() => {
				const resolveCanon = (p: string) => {
					try {
						return (fs.realpathSync.native ?? fs.realpathSync)(p);
					} catch {
						return path.resolve(p);
					}
				};
				const norm = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
				const resolvedParent = norm(resolveCanon(parentRepo));
				const resolvedTarget = norm(resolveCanon(targetRepo));
				const rel = path.relative(resolvedParent, resolvedTarget);
				return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
			})();
			if (!isKnownRepoPath(targetRepo) && !insideParent) {
				this.logger.log('Dropped "' + msg.command + '" message for untrusted targetRepo: ' + targetRepo);
				return;
			}
		}
		const isMutating = GitGraphView.REPO_MUTATING_COMMANDS.has(msg.command);
		const mutationRepo = isMutating
			? (typeof (msg as { targetRepo?: unknown }).targetRepo === 'string'
				? (msg as { targetRepo: string }).targetRepo
				: ('repo' in msg && typeof (msg as { repo?: unknown }).repo === 'string'
					? (msg as { repo: string }).repo
					: null))
			: null;

		const execute = async () => {
			this.repoFileWatcher.mute();

			try {
				await this.handleMessage(msg);
			} catch (error) {
				this.logger.logError('Failed to handle "' + msg.command + '" message: ' + error);
				showErrorMessage(t('actionHandlingError'));
			} finally {
				this.repoFileWatcher.unmute();
				if (isMutating) {
					// The handler ran with the RepoFileWatcher muted, so any repository change it made
					// bypassed the watcher-based cache invalidation. Drop the cached commit data even
					// when the action failed: a partially completed action (e.g. a conflicted merge)
					// may still have moved refs, and the cost of re-running Git once is negligible.
					this.clearCommitCache();
				}
			}
		};

		if (mutationRepo === null) {
			return execute();
		}

		// Serialise mutating Git commands per repository so rapid or overlapping actions never
		// collide on `.git/index.lock`, `.git/HEAD.lock`, or in-progress rebase directories.
		const previous = this.repoMutationChains.get(mutationRepo) ?? Promise.resolve();
		const next = previous.catch(() => { }).then(execute);
		this.repoMutationChains.set(mutationRepo, next);
		try {
			await next;
		} finally {
			if (this.repoMutationChains.get(mutationRepo) === next) {
				this.repoMutationChains.delete(mutationRepo);
			}
		}
	}

	/**
	 * Forward a data-loss warning returned by an action to the view: its standard warning dialog
	 * shows the message (with the mascot image), and confirming re-sends the original request
	 * with its confirmed flag set.
	 * @param result The action result: a warning, or an array that may hold one.
	 * @param request The original request, replayed on confirmation.
	 * @returns TRUE when a warning was forwarded and the action must not report a result.
	 */
	private sendLossWarning(result: ErrorInfo | LossWarning | ReadonlyArray<ErrorInfo | LossWarning>, request: RequestMessage): boolean {
		const isLossWarning = (item: unknown): item is LossWarning =>
			item !== null && item !== undefined && typeof item === 'object' && 'message' in item;
		const warning = Array.isArray(result) ? result.find(isLossWarning) : (isLossWarning(result) ? result : undefined);
		if (warning === undefined) return false;
		this.sendMessage({ command: 'lossWarning', message: warning.message, retry: { ...request, confirmed: true } as RequestMessage });
		return true;
	}

	/**
	 * Handle a message sent from the front-end.
	 * Any error thrown by a handler is caught and logged by `respondToMessage`.
	 * @param msg The message that was received.
	 */
	private async handleMessage(msg: RequestMessage) {
		let errorInfos: ErrorInfo[];

		switch (msg.command) {
			case 'abortOperation':
				this.sendMessage({
					command: 'abortOperation',
					error: await this.dataSource.abortOperation(msg.repo, msg.type)
				});
				break;
			case 'skipOperation':
				this.sendMessage({
					command: 'skipOperation',
					error: await this.dataSource.skipOperation(msg.repo, msg.type)
				});
				break;
			case 'addRemote':
				this.sendMessage({
					command: 'addRemote',
					error: await this.dataSource.addRemote(msg.repo, msg.name, msg.url, msg.pushUrl, msg.fetch)
				});
				break;
			case 'addTag':
				errorInfos = [await this.dataSource.addTag(msg.repo, msg.tagName, msg.commitHash, msg.type, msg.message, msg.force)];
				if (errorInfos[0] === null && msg.pushToRemote !== null) {
					errorInfos.push(...await this.dataSource.pushTag(msg.repo, msg.tagName, [msg.pushToRemote], msg.commitHash, msg.pushSkipRemoteCheck));
				}
				this.sendMessage({
					command: 'addTag',
					repo: msg.repo,
					tagName: msg.tagName,
					pushToRemote: msg.pushToRemote,
					commitHash: msg.commitHash,
					errors: errorInfos
				});
				break;
			case 'applyStash':
				this.sendMessage({
					command: 'applyStash',
					error: await this.dataSource.applyStash(msg.repo, msg.selector, msg.reinstateIndex)
				});
				break;
			case 'branchFromStash': {
				const branchFromStashResult = await this.dataSource.branchFromStash(msg.repo, msg.selector, msg.branchName, msg.confirmed === true);
				if (this.sendLossWarning(branchFromStashResult, msg)) break;
				this.sendMessage({
					command: 'branchFromStash',
					error: <ErrorInfo>branchFromStashResult
				});
				break;
			}
			case 'checkoutBranch': {
				const checkoutResult = await this.dataSource.checkoutBranch(msg.repo, msg.branchName, msg.remoteBranch, msg.confirmed === true);
				if (this.sendLossWarning(checkoutResult, msg)) break;
				errorInfos = [<ErrorInfo>checkoutResult];
				if (errorInfos[0] === null && msg.pullAfterwards !== null) {
					errorInfos.push(await this.dataSource.pullBranch(msg.repo, msg.pullAfterwards.branchName, msg.pullAfterwards.remote, msg.pullAfterwards.createNewCommit, msg.pullAfterwards.squash, msg.pullAfterwards.rebase === true));
				}
				this.sendMessage({
					command: 'checkoutBranch',
					pullAfterwards: msg.pullAfterwards,
					errors: errorInfos
				});
				break;
			}
			case 'checkoutCommit': {
				const checkoutResult = await this.dataSource.checkoutCommit(msg.repo, msg.commitHash, msg.confirmed === true);
				if (this.sendLossWarning(checkoutResult, msg)) break;
				this.sendMessage({
					command: 'checkoutCommit',
					error: <ErrorInfo>checkoutResult
				});
				break;
			}
			case 'cherrypickCommit':
				errorInfos = [await this.dataSource.cherrypickCommit(msg.repo, msg.commitHash, msg.parentIndex, msg.recordOrigin, msg.noCommit)];
				if (errorInfos[0] === null && msg.noCommit) {
					errorInfos.push(await viewScm());
				}
				this.sendMessage({ command: 'cherrypickCommit', errors: errorInfos });
				break;
			case 'cleanUntrackedFiles':
				this.sendMessage({
					command: 'cleanUntrackedFiles',
					error: await this.dataSource.cleanUntrackedFiles(msg.repo, msg.directories)
				});
				break;
			case 'commitFixup':
				this.sendMessage({
					command: 'commitFixup',
					error: await this.dataSource.createFixupCommit(msg.repo, msg.commitHash)
				});
				break;
			case 'commitSquash':
				this.sendMessage({
					command: 'commitSquash',
					error: await this.dataSource.createSquashCommit(msg.repo, msg.commitHash)
				});
				break;
			case 'continueOperation':
				this.sendMessage({
					command: 'continueOperation',
					error: await this.dataSource.continueOperation(msg.repo, msg.type)
				});
				break;
			case 'repoStatistics': {
				const { authors, activity } = await this.dataSource.getRepoStatistics(msg.repo);
				this.sendMessage({ command: 'repoStatistics', repo: msg.repo, authors: authors, activity: activity });
				break;
			}
			case 'worktreeList': {
				const worktrees = await this.dataSource.getWorktrees(msg.repo);
				this.sendMessage({
					command: 'worktreeList',
					repo: msg.repo,
					worktrees: worktrees,
					// VS Code only ever focuses the window already showing a folder - it never opens a
					// second one for it, so the view offers no "open in new window" action for these
					currentWindowPaths: worktrees.filter((worktree) => isWindowFolder(getPathFromStr(worktree.path))).map((worktree) => worktree.path)
				});
				break;
			}
			case 'worktreeAdd':
				this.sendMessage({
					command: 'worktreeAdd',
					error: await this.dataSource.addWorktree(msg.repo, msg.path, msg.branch, msg.newBranch, msg.detach === true)
				});
				break;
			case 'worktreeLock':
				this.sendMessage({
					command: 'worktreeLock',
					error: await this.dataSource.lockWorktree(msg.repo, msg.path, msg.reason)
				});
				break;
			case 'worktreeUnlock':
				this.sendMessage({
					command: 'worktreeUnlock',
					error: await this.dataSource.unlockWorktree(msg.repo, msg.path)
				});
				break;
			case 'worktreeOpen': {
				let openErr: ErrorInfo = null;
				try {
					await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(msg.path), true);
				} catch (e) {
					openErr = e instanceof Error ? e.message : String(e);
				}
				this.sendMessage({ command: 'worktreeOpen', error: openErr });
				break;
			}
			case 'worktreeRemove':
				this.sendMessage({
					command: 'worktreeRemove',
					error: await this.dataSource.removeWorktree(msg.repo, msg.path, msg.force)
				});
				break;
			case 'worktreePrune':
				this.sendMessage({
					command: 'worktreePrune',
					error: await this.dataSource.pruneWorktrees(msg.repo)
				});
				break;
			case 'clearStashes':
				this.sendMessage({
					command: 'clearStashes',
					error: await this.dataSource.clearStashes(msg.repo)
				});
				break;
			case 'createPatch':
				this.sendMessage({
					command: 'createPatch',
					error: await createPatch(msg.repo, msg.commitHash, this.dataSource)
				});
				break;
			case 'stageAndCommit':
				this.sendMessage({
					command: 'stageAndCommit',
					error: await this.dataSource.stageAndCommit(msg.repo, msg.message, msg.stageAll, msg.amend === true)
				});
				break;
			case 'updateSubmodules':
				this.sendMessage({
					command: 'updateSubmodules',
					error: await this.dataSource.updateSubmodules(msg.repo)
				});
				break;
			case 'submoduleList': {
				const result = await this.dataSource.getSubmoduleTree(msg.repo);
				this.sendMessage({
					command: 'submoduleList',
					repo: msg.repo,
					submodules: result.submodules,
					error: result.error
				});
				break;
			}
			case 'submoduleUpdate': {
				const err = await this.dataSource.updateSubmodule(msg.targetRepo, msg.submodulePath, msg.init, msg.recursive, msg.remote);
				this.sendMessage({ command: 'submoduleUpdate', error: err });
				break;
			}
			case 'submoduleSync': {
				const err = await this.dataSource.syncSubmodule(msg.targetRepo, msg.submodulePath, msg.recursive);
				this.sendMessage({ command: 'submoduleSync', error: err });
				break;
			}
			case 'submoduleAdd': {
				const err = await this.dataSource.addSubmodule(msg.targetRepo, msg.url, msg.path, msg.branch);
				this.sendMessage({ command: 'submoduleAdd', error: err });
				break;
			}
			case 'submoduleDeinit': {
				const err = await this.dataSource.deinitSubmodule(msg.targetRepo, msg.submodulePath, msg.force);
				this.sendMessage({ command: 'submoduleDeinit', error: err });
				break;
			}
			case 'submoduleRemove': {
				const err = await this.dataSource.removeSubmodule(msg.targetRepo, msg.submodulePath, msg.force);
				this.sendMessage({ command: 'submoduleRemove', error: err });
				break;
			}
			case 'submoduleOpen': {
				let openErr: ErrorInfo = null;
				try {
					await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(msg.path), true);
				} catch (e) {
					openErr = e instanceof Error ? e.message : String(e);
				}
				this.sendMessage({ command: 'submoduleOpen', error: openErr });
				break;
			}
			case 'pushAllTags':
				this.sendMessage({
					command: 'pushAllTags',
					error: await this.dataSource.pushAllTags(msg.repo, msg.remote)
				});
				break;
			case 'reflog': {
				const reflog = await this.dataSource.getReflog(msg.repo, msg.ref, msg.limit);
				this.sendMessage({
					command: 'reflog',
					repo: msg.repo,
					ref: msg.ref,
					requestId: msg.requestId,
					entries: reflog.entries,
					moreAvailable: reflog.moreAvailable,
					error: reflog.error
				});
				break;
			}
			case 'predictConflicts':
				this.sendMessage({
					command: 'predictConflicts',
					repo: msg.repo,
					ours: msg.ours,
					theirs: msg.theirs,
					prediction: await this.dataSource.predictConflicts(msg.repo, msg.ours, msg.theirs)
				});
				break;
			case 'commitDetails': {
				const commitDetailsPromise: Promise<GitCommitDetailsData> = msg.commitHash === UNCOMMITTED
					? this.dataSource.getUncommittedDetails(msg.repo)
					: msg.stash === null
						? this.dataSource.getCommitDetails(msg.repo, msg.commitHash, msg.hasParents)
						: this.dataSource.getStashDetails(msg.repo, msg.commitHash, msg.stash);
				const avatarPromise: Promise<string | null> = msg.avatarEmail !== null ? this.avatarManager.getAvatarImage(msg.avatarEmail) : Promise.resolve(null);
				const data = await Promise.all([commitDetailsPromise, avatarPromise]);
				this.sendMessage({
					command: 'commitDetails',
					repo: msg.repo,
					...data[0],
					avatar: data[1],
					codeReview: msg.commitHash !== UNCOMMITTED ? this.extensionState.getCodeReview(msg.repo, msg.commitHash) : null,
					refresh: msg.refresh
				});
				break;
			}
			case 'commitBodies': {
				let bodies: { [hash: string]: string } = {};
				try {
					bodies = await this.dataSource.getCommitBodies(msg.repo, msg.commitHashes);
				} catch (error) {
					this.logger.logError('Failed to load commit bodies: ' + error);
				}
				this.sendMessage({ command: 'commitBodies', repo: msg.repo, bodies: bodies, requestId: msg.requestId });
				break;
			}
			case 'commitFileCounts': {
				const counts = await this.dataSource.getCommitFileCounts(msg.repo, msg.from, msg.to, msg.paths);
				this.sendMessage({
					command: 'commitFileCounts',
					repo: msg.repo,
					commitHash: msg.commitHash,
					compareWithHash: msg.compareWithHash,
					counts: counts.counts,
					paths: msg.paths,
					error: counts.error
				});
				break;
			}
			case 'compareCommits':
				this.sendMessage({
					command: 'compareCommits',
					repo: msg.repo,
					commitHash: msg.commitHash,
					compareWithHash: msg.compareWithHash,
					...await this.dataSource.getCommitComparison(msg.repo, msg.fromHash, msg.toHash),
					codeReview: msg.toHash !== UNCOMMITTED ? this.extensionState.getCodeReview(msg.repo, msg.fromHash + '-' + msg.toHash) : null,
					refresh: msg.refresh
				});
				break;
			case 'copyFilePath':
				this.sendMessage({
					command: 'copyFilePath',
					error: await copyFilePathToClipboard(msg.repo, msg.filePath, msg.absolute)
				});
				break;
			case 'copyToClipboard':
				this.sendMessage({
					command: 'copyToClipboard',
					type: msg.type,
					error: await copyToClipboard(msg.data)
				});
				break;
			case 'createArchive':
				this.sendMessage({
					command: 'createArchive',
					error: await archive(msg.repo, msg.ref, this.dataSource)
				});
				break;
			case 'createBranch': {
				const createResult = await this.dataSource.createBranch(msg.repo, msg.branchName, msg.commitHash, msg.checkout, msg.force, msg.confirmed === true);
				if (this.sendLossWarning(createResult, msg)) break;
				this.sendMessage({
					command: 'createBranch',
					errors: <ErrorInfo[]>createResult
				});
				break;
			}
			case 'createPullRequest':
				errorInfos = [<ErrorInfo>(msg.push ? await this.dataSource.pushBranch(msg.repo, msg.sourceBranch, msg.sourceRemote, true, GitPushBranchMode.Normal) : null)];
				if (errorInfos[0] === null) {
					errorInfos.push(await createPullRequest(msg.config, msg.sourceOwner, msg.sourceRepo, msg.sourceBranch));
				}
				this.sendMessage({
					command: 'createPullRequest',
					push: msg.push,
					errors: errorInfos
				});
				break;
			case 'deleteBranch':
				errorInfos = [await this.dataSource.deleteBranch(msg.repo, msg.branchName, msg.forceDelete)];
				if (errorInfos[0] === null) {
					for (let i = 0; i < msg.deleteOnRemotes.length; i++) {
						errorInfos.push(await this.dataSource.deleteRemoteBranch(msg.repo, msg.branchName, msg.deleteOnRemotes[i]));
					}
				}
				this.sendMessage({
					command: 'deleteBranch',
					repo: msg.repo,
					branchName: msg.branchName,
					deleteOnRemotes: msg.deleteOnRemotes,
					errors: errorInfos
				});
				break;
			case 'deleteRemote':
				this.sendMessage({
					command: 'deleteRemote',
					error: await this.dataSource.deleteRemote(msg.repo, msg.name)
				});
				break;
			case 'deleteRemoteBranch':
				this.sendMessage({
					command: 'deleteRemoteBranch',
					error: await this.dataSource.deleteRemoteBranch(msg.repo, msg.branchName, msg.remote)
				});
				break;
			case 'deleteTag':
				this.sendMessage({
					command: 'deleteTag',
					error: await this.dataSource.deleteTag(msg.repo, msg.tagName, msg.deleteOnRemote)
				});
				break;
			case 'deleteUserDetails':
				errorInfos = [];
				if (msg.name) {
					errorInfos.push(await this.dataSource.unsetConfigValue(msg.repo, GitConfigKey.UserName, msg.location));
				}
				if (msg.email) {
					errorInfos.push(await this.dataSource.unsetConfigValue(msg.repo, GitConfigKey.UserEmail, msg.location));
				}
				// A Global location write never touches the repository's `.git/config`, so the
				// watcher-based cache invalidation cannot fire for it: drop the cached config data
				// explicitly, so the settings widget re-render reflects the change immediately
				this.dataSource.invalidateConfigCache(msg.repo);
				this.sendMessage({
					command: 'deleteUserDetails',
					errors: errorInfos
				});
				break;
			case 'dropCommit':
				this.sendMessage({
					command: 'dropCommit',
					error: await this.dataSource.dropCommit(msg.repo, msg.commitHash)
				});
				break;
			case 'dropStash':
				this.sendMessage({
					command: 'dropStash',
					error: await this.dataSource.dropStash(msg.repo, msg.selector)
				});
				break;
			case 'editRemote':
				this.sendMessage({
					command: 'editRemote',
					error: await this.dataSource.editRemote(msg.repo, msg.nameOld, msg.nameNew, msg.urlOld, msg.urlNew, msg.pushUrlOld, msg.pushUrlNew)
				});
				break;
			case 'editUserDetails':
				errorInfos = [
					await this.dataSource.setConfigValue(msg.repo, GitConfigKey.UserName, msg.name, msg.location),
					await this.dataSource.setConfigValue(msg.repo, GitConfigKey.UserEmail, msg.email, msg.location)
				];
				if (errorInfos[0] === null && errorInfos[1] === null) {
					if (msg.deleteLocalName) {
						errorInfos.push(await this.dataSource.unsetConfigValue(msg.repo, GitConfigKey.UserName, GitConfigLocation.Local));
					}
					if (msg.deleteLocalEmail) {
						errorInfos.push(await this.dataSource.unsetConfigValue(msg.repo, GitConfigKey.UserEmail, GitConfigLocation.Local));
					}
				}
				// A Global location write never touches the repository's `.git/config`, so the
				// watcher-based cache invalidation cannot fire for it: drop the cached config data
				// explicitly, so the settings widget re-render reflects the change immediately
				this.dataSource.invalidateConfigCache(msg.repo);
				this.sendMessage({
					command: 'editUserDetails',
					errors: errorInfos
				});
				break;
			case 'endCodeReview':
				this.extensionState.endCodeReview(msg.repo, msg.id);
				break;
			case 'exportRepoConfig':
				this.sendMessage({
					command: 'exportRepoConfig',
					error: await this.repoManager.exportRepoConfig(msg.repo)
				});
				break;
			case 'fetch': {
				const fetchError = await this.dataSource.fetch(msg.repo, msg.name, msg.prune, msg.pruneTags);
				// A plain fetch may update the change refs of the configured fetch refspecs: the
				// cached Gerrit data of this repository must be re-derived from the remote on the next load
				if (fetchError === null) this.gerritStaleRepos.add(msg.repo);
				this.sendMessage({
					command: 'fetch',
					error: fetchError
				});
				break;
			}
			case 'fetchAvatar':
				this.avatarManager.fetchAvatarImage(msg.email, msg.repo, msg.remote, msg.commits);
				break;
			case 'fetchIntoLocalBranch':
				{
					const fetchIntoBranchResult = await this.dataSource.fetchIntoLocalBranch(msg.repo, msg.remote, msg.remoteBranch, msg.localBranch, msg.force, msg.confirmed === true);
					if (this.sendLossWarning(fetchIntoBranchResult, msg)) break;
					this.sendMessage({
						command: 'fetchIntoLocalBranch',
						error: <ErrorInfo>fetchIntoBranchResult
					});
				}
				break;
			case 'countCommitsBefore':
				this.sendMessage({
					command: 'countCommitsBefore',
					repo: msg.repo,
					hash: msg.hash,
					count: await this.dataSource.countCommitsBefore(msg.repo, msg.branches, msg.hash, msg.showRemoteBranches, msg.includeCommitsMentionedByReflogs)
				});
				break;
			case 'loadCommits': {
				this.loadCommitsRefreshId = msg.refreshId;
				const startTime = Date.now();
				// Remote-tracking refs dominate the ref scan on repositories with many of them (a
				// Gerrit one above all), so the first response is sent WITHOUT them: the local
				// branch and tag pills render immediately, and the complete ref set follows
				// asynchronously (see `sendRemoteRefsFollowUp`). Only while the view is EMPTY for
				// this repository: once it renders commits for `msg.repo`, a stripped response would
				// regress it.
				const deferRemoteRefs = msg.showRemoteBranches && this.viewCommitsRepo !== msg.repo;
				// A hard refresh (e.g. the Refresh button) must observe fresh repository state even if
				// the commit cache is still warm (e.g. a watcher event swallowed by the watcher's
				// post-action suppression window): bypass the commit cache
				if (!msg.gerritFetchRefs) {
					// Gerrit integration disabled for this repository: load the commits without any Gerrit data
					const commitData = await this.getCommitsCached(msg, null, true, msg.hard, deferRemoteRefs);
					if (this.isDisposed() || this.loadCommitsRefreshId !== msg.refreshId) break;
					this.sendMessage({
						command: 'loadCommits',
						refreshId: msg.refreshId,
						onlyFollowFirstParent: msg.onlyFollowFirstParent,
						gerritStates: null,
						uncommittedPending: true,
						...commitData
					});
					if (commitData.commits.length > 0) this.viewCommitsRepo = msg.repo;
					this.logger.log('Loaded ' + commitData.commits.length + ' commits in ' + (Date.now() - startTime) + ' ms');
					// runs asynchronously (never awaited): the remote refs first, then the "Uncommitted Changes" status on top of the complete data
					void this.sendRemoteRefsFollowUp(msg, null, commitData, null, true, msg.hard)
						.then((complete) => this.sendUncommittedChangesFollowUp(msg, complete))
						.catch((err) => this.logger.logError('loadCommits follow-up failed: ' + err));
				} else if (this.gerritCache.has(msg.repo) && msg.hard !== true && !this.gerritStaleRepos.has(msg.repo)
					&& this.gerritCache.get(msg.repo)!.fetchLimit === this.gerritFetchLimitOf(msg)) {
					// The Gerrit data is already cached (under the requested fetch limit): serve it instantly from the cache
					const page = await this.loadGerritPage(msg, this.gerritCache.get(msg.repo)!, null, null, deferRemoteRefs);
					if (this.isDisposed() || this.loadCommitsRefreshId !== msg.refreshId) break;
					const commitData = page.commitData;
					this.sendMessage({
						command: 'loadCommits',
						refreshId: msg.refreshId,
						onlyFollowFirstParent: msg.onlyFollowFirstParent,
						gerritStates: page.states,
						uncommittedPending: true,
						...commitData
					});
					if (commitData.commits.length > 0) this.viewCommitsRepo = msg.repo;
					this.logger.log('Loaded ' + commitData.commits.length + ' commits in ' + (Date.now() - startTime) + ' ms');
					// runs asynchronously (never awaited): the remote refs first, then the "Uncommitted Changes" status on top of the complete data
					void this.sendRemoteRefsFollowUp(msg, page.refs, commitData, page.states, true, msg.hard)
						.then((complete) => this.sendUncommittedChangesFollowUp(msg, complete, page.states))
						.catch((err) => this.logger.logError('loadCommits follow-up failed: ' + err));
				} else {
					// No fresh Gerrit data (the extension just started, the repository was marked
					// stale, or a hard refresh was requested): render the branch graph IMMEDIATELY
					// with the stale Gerrit data (if any) — the first paint must never wait for the
					// Gerrit pipeline (the local meta parsing and, only for a repository the user
					// asked to fetch, the network fetch) NOR for the working-tree status scan, which
					// on a large working tree costs seconds and is deferred exactly as in the
					// Gerrit-less path above.
					// This response is marked `gerritPending`, and the pipeline completes
					// asynchronously in stages: the remote refs, then the badges once the metas are
					// parsed (usually by the Rust engine, in one call), then the review timelines,
					// and the "Uncommitted Changes" row last.
					const staleCache = this.gerritCache.get(msg.repo) || null;
					const stalePage = staleCache !== null ? await this.loadGerritPage(msg, staleCache, null, null, deferRemoteRefs) : null;
					const staleRefs = stalePage !== null ? stalePage.refs : null;
					const staleStates = stalePage !== null ? stalePage.states : null;
					const commitData = stalePage !== null ? stalePage.commitData : await this.getCommitsCached(msg, null, true, msg.hard, deferRemoteRefs);
					if (this.isDisposed() || this.loadCommitsRefreshId !== msg.refreshId) break;
					this.sendMessage({
						command: 'loadCommits',
						refreshId: msg.refreshId,
						onlyFollowFirstParent: msg.onlyFollowFirstParent,
						gerritPending: true,
						gerritStates: staleStates,
						uncommittedPending: true,
						...commitData
					});
					if (commitData.commits.length > 0) this.viewCommitsRepo = msg.repo;
					// runs asynchronously (never awaited): the remote refs, then the Gerrit pipeline
					// on top of the complete data, then the "Uncommitted Changes" status last (on
					// the commit data the Gerrit stages actually rendered, which may be fresher)
					void this.sendRemoteRefsFollowUp(msg, staleRefs, commitData, staleStates, true, msg.hard).then(async (complete) => {
						if (this.isDisposed() || this.loadCommitsRefreshId !== msg.refreshId) return;
						const result = await this.loadCommitsGerritFollowUp(msg, staleRefs, complete);
						if (this.isDisposed() || this.loadCommitsRefreshId !== msg.refreshId) return;
						await this.sendUncommittedChangesFollowUp(msg, result.commitData, result.states);
					}).catch((err) => this.logger.logError('loadCommits gerrit follow-up failed: ' + err));
				}
				break;
			}
			case 'fetchPullRequest': {
				const remote = await this.fetchPullRequests(msg.repo);
				this.sendMessage({
					command: 'pullRequestStatus',
					repo: msg.repo,
					prs: remote === null ? null : remote.prs
				});
				if (remote !== null) await this.fetchPullRequestHeadRefs(msg.repo, remote);
				break;
			}
			case 'setInterfaceLanguage': {
				this.sendMessage({
					command: 'setInterfaceLanguage',
					error: await this.setInterfaceLanguage(msg.language)
				});
				break;
			}
			case 'setGlobalSetting': {
				// The response leaves only after the save finished - for 'commitAuthors' that
				// includes the global Git configuration writes (defaulting or clearing the
				// global author). The flag tells the webview to reload the repository
				// configuration from that post-save state: a reload issued next to the save
				// races those writes and renders the pre-save global author in the Settings
				// Widget's "Use Global Author" row.
				this.sendMessage({
					command: 'setGlobalSetting',
					setting: msg.setting,
					authorConfigTouched: msg.setting === 'commitAuthors',
					error: await this.setGlobalSetting(msg.setting, msg.value, msg.previousValue)
				});
				break;
			}
			case 'gerritSetFetchRefs': {
				this.sendMessage(await this.gerritSetFetchRefs(msg));
				break;
			}
			case 'loadConfig': {
				// The id rides the response back: drop superseded responses on the host side too,
				// so a slow pre-change read never races a newer request.
				this.loadConfigRefreshId = msg.refreshId;
				const configData = await this.dataSource.getConfig(msg.repo, msg.remotes);
				if (this.isDisposed() || this.loadConfigRefreshId !== msg.refreshId) break;
				this.sendMessage({
					command: 'loadConfig',
					repo: msg.repo,
					refreshId: msg.refreshId,
					...configData
				});
				break;
			}
			case 'loadRepoInfo': {
				this.loadRepoInfoRefreshId = msg.refreshId;
				const startTime = Date.now();
				// The remote-tracking refs are NOT scanned for this response while the view is
				// EMPTY for this repository (see `viewCommitsRepo`): the branch dropdown starts
				// local-only, and the complete list rides along the follow-up `loadCommits`
				// response that carries the remote pills — the branch list and the pills come from
				// the same ref scan, so it is run once.
				const deferRemoteRefs = msg.showRemoteBranches && this.viewCommitsRepo !== msg.repo;
				const [repoInfo, operationState] = await Promise.all([
					this.dataSource.getRepoInfo(msg.repo, msg.showRemoteBranches, msg.showStashes, msg.hideRemotes, deferRemoteRefs),
					this.dataSource.getOperationState(msg.repo)
				]);
				if (this.isDisposed() || this.loadRepoInfoRefreshId !== msg.refreshId) break;
				let isRepo = true;
				if (repoInfo.error) {
					// If an error occurred, check to make sure the repo still exists
					isRepo = (await this.dataSource.repoRoot(msg.repo)) !== null;
					if (this.isDisposed() || this.loadRepoInfoRefreshId !== msg.refreshId) break;
					if (!isRepo) repoInfo.error = null; // If the error is caused by the repo no longer existing, clear the error message
				}
				this.sendMessage({
					command: 'loadRepoInfo',
					refreshId: msg.refreshId,
					...repoInfo,
					isRepo: isRepo,
					remoteRefsPending: deferRemoteRefs || undefined,
					operationState: operationState
				});
				this.logger.log('Loaded repository info in ' + (Date.now() - startTime) + ' ms (' + repoInfo.branches.length + ' branches)');
				if (msg.repo !== this.currentRepo && this.repoManager.isKnownRepo(msg.repo) && isRepo) {
					this.currentRepo = msg.repo;
					this.extensionState.setLastActiveRepo(msg.repo);
					// With `repository.autoRefresh` disabled the view must not watch the repository:
					// no file system watchers are created, and the graph only refreshes on a manual
					// Refresh (or on the response of a Git action the user ran).
					if (getConfig().autoRefresh) {
						this.repoFileWatcher.start(msg.repo);
					} else {
						this.repoFileWatcher.stop();
					}
					// The signature of the previous repository says nothing about this one
					this.lastRepoSignature = null;
					// The uncommitted count of the previous repository says nothing about this one
					this.uncommittedStabiliser.reset();
					if (this.viewCommitsRepo !== msg.repo) {
						this.viewCommitsRepo = null;
					}
				}
				break;
			}
			case 'loadRepos':
				if (!msg.check || !await this.repoManager.checkReposExist()) {
					// If not required to check repos, or no changes were found when checking, respond with repos
					this.respondLoadRepos(this.repoManager.getRepos(), null);
				}
				break;
			case 'merge':
				this.sendMessage({
					command: 'merge',
					actionOn: msg.actionOn,
					error: await this.dataSource.merge(msg.repo, msg.obj, msg.actionOn, msg.createNewCommit, msg.squash, msg.noCommit)
				});
				break;
			case 'openExtensionSettings':
				this.sendMessage({
					command: 'openExtensionSettings',
					error: await openExtensionSettings()
				});
				break;
			case 'openLogFile':
				this.sendMessage({
					command: 'openLogFile',
					error: await this.openLogFile()
				});
				break;
			case 'openExternalDirDiff':
				this.sendMessage({
					command: 'openExternalDirDiff',
					error: await this.dataSource.openExternalDirDiff(msg.repo, msg.fromHash, msg.toHash, msg.isGui)
				});
				break;
			case 'openCompareTab':
				CommitComparisonView.open(this.extensionPath, this.dataSource, msg.repo, msg.fromHash, msg.toHash, msg.singleCommit);
				break;
			case 'openExternalUrl':
				this.sendMessage({
					command: 'openExternalUrl',
					error: await openExternalUrl(msg.url)
				});
				break;
			case 'openFile':
				this.sendMessage({
					command: 'openFile',
					error: await openFile(msg.repo, msg.filePath, msg.hash, this.dataSource)
				});
				break;
			case 'openTerminal':
				this.sendMessage({
					command: 'openTerminal',
					error: await this.dataSource.openGitTerminal(msg.repo, null, msg.name)
				});
				break;
			case 'popStash':
				this.sendMessage({
					command: 'popStash',
					error: await this.dataSource.popStash(msg.repo, msg.selector, msg.reinstateIndex)
				});
				break;
			case 'pruneRemote':
				this.sendMessage({
					command: 'pruneRemote',
					error: await this.dataSource.pruneRemote(msg.repo, msg.name)
				});
				break;
			case 'pullBranch':
				this.sendMessage({
					command: 'pullBranch',
					error: await this.dataSource.pullBranch(msg.repo, msg.branchName, msg.remote, msg.createNewCommit, msg.squash, msg.rebase === true)
				});
				break;
			case 'pushBranch': {
				const pushResult = await this.dataSource.pushBranchToMultipleRemotes(msg.repo, msg.branchName, msg.remotes, msg.setUpstream, msg.mode, msg.confirmed === true);
				if (this.sendLossWarning(pushResult, msg)) break;
				this.sendMessage({
					command: 'pushBranch',
					willUpdateBranchConfig: msg.willUpdateBranchConfig,
					errors: <ErrorInfo[]>pushResult
				});
				break;
			}
			case 'pushStash':
				this.sendMessage({
					command: 'pushStash',
					error: await this.dataSource.pushStash(msg.repo, msg.message, msg.includeUntracked, msg.staged === true)
				});
				break;
			case 'pushTag':
				this.sendMessage({
					command: 'pushTag',
					repo: msg.repo,
					tagName: msg.tagName,
					remotes: msg.remotes,
					commitHash: msg.commitHash,
					errors: await this.dataSource.pushTag(msg.repo, msg.tagName, msg.remotes, msg.commitHash, msg.skipRemoteCheck)
				});
				break;
			case 'rebase':
				this.sendMessage({
					command: 'rebase',
					actionOn: msg.actionOn,
					interactive: msg.interactive,
					error: await this.dataSource.rebase(msg.repo, msg.obj, msg.actionOn, msg.ignoreDate, msg.interactive, msg.autosquash, msg.autostash === true)
				});
				break;
			case 'renameBranch':
				this.sendMessage({
					command: 'renameBranch',
					error: await this.dataSource.renameBranch(msg.repo, msg.oldName, msg.newName)
				});
				break;
			case 'rescanForRepos':
				if (!(await this.repoManager.searchWorkspaceForRepos())) {
					showErrorMessage(t('noReposInWorkspace'));
				}
				break;
			case 'resetFileToRevision':
				this.sendMessage({
					command: 'resetFileToRevision',
					error: await this.dataSource.resetFileToRevision(msg.repo, msg.commitHash, msg.filePath)
				});
				break;
			case 'resetToCommit': {
				const resetResult = await this.dataSource.resetToCommit(msg.repo, msg.commit, msg.resetMode, msg.confirmed === true);
				if (this.sendLossWarning(resetResult, msg)) break;
				this.sendMessage({
					command: 'resetToCommit',
					error: <ErrorInfo>resetResult
				});
				break;
			}
			case 'revertCommit':
				this.sendMessage({
					command: 'revertCommit',
					error: await this.dataSource.revertCommit(msg.repo, msg.commitHash, msg.parentIndex)
				});
				break;
			case 'editCommitMessage':
				this.sendMessage({
					command: 'editCommitMessage',
					error: await this.dataSource.editCommitMessage(msg.repo, msg.commitHash, msg.message, msg.authorName, msg.authorEmail)
				});
				break;

			case 'undoLastCommit':
				this.sendMessage({
					command: 'undoLastCommit',
					error: await this.dataSource.undoLastCommit(msg.repo)
				});
				break;

			case 'setGlobalViewState':
				this.sendMessage({
					command: 'setGlobalViewState',
					error: await this.extensionState.setGlobalViewState(msg.state)
				});
				break;
			case 'setRepoState':
				this.repoManager.setRepoState(msg.repo, msg.state);
				break;
			case 'setViewSnapshot':
				this.extensionState.setViewSnapshot(msg.snapshot);
				break;
			case 'setWorkspaceViewState':
				this.sendMessage({
					command: 'setWorkspaceViewState',
					error: await this.extensionState.setWorkspaceViewState(msg.state)
				});
				break;
			case 'showErrorMessage':
				showErrorMessage(msg.message);
				break;
			case 'startCodeReview':
				this.sendMessage({
					command: 'startCodeReview',
					commitHash: msg.commitHash,
					compareWithHash: msg.compareWithHash,
					...await this.extensionState.startCodeReview(msg.repo, msg.id, msg.files, msg.lastViewedFile)
				});
				break;
			case 'tagDetails':
				this.sendMessage({
					command: 'tagDetails',
					tagName: msg.tagName,
					commitHash: msg.commitHash,
					...await this.dataSource.getTagDetails(msg.repo, msg.tagName)
				});
				break;
			case 'updateCodeReview':
				this.sendMessage({
					command: 'updateCodeReview',
					error: await this.extensionState.updateCodeReview(msg.repo, msg.id, msg.remainingFiles, msg.lastViewedFile)
				});
				break;
			case 'viewDiff':
				this.sendMessage({
					command: 'viewDiff',
					error: await viewDiff(msg.repo, msg.fromHash, msg.toHash, msg.oldFilePath, msg.newFilePath, msg.type)
				});
				break;
			case 'viewDiffBinary':
				// The native Diff View can't show a binary/image file (both panes would be
				// empty): the same standalone tab the Commit Comparison View opens for one does.
				BinaryCompareView.open(this.dataSource, msg.repo, resolveDiffFromHash(msg.fromHash, msg.toHash), msg.toHash, {
					oldFilePath: msg.oldFilePath,
					newFilePath: msg.newFilePath,
					type: msg.type,
					additions: null,
					deletions: null
				});
				break;
			case 'viewDiffWithWorkingFile':
				this.sendMessage({
					command: 'viewDiffWithWorkingFile',
					error: await viewDiffWithWorkingFile(msg.repo, msg.hash, msg.filePath, this.dataSource)
				});
				break;
			case 'viewFileAtRevision':
				this.sendMessage({
					command: 'viewFileAtRevision',
					error: await viewFileAtRevision(msg.repo, msg.hash, msg.filePath)
				});
				break;
			case 'viewScm':
				this.sendMessage({
					command: 'viewScm',
					error: await viewScm()
				});
				break;
		}
	}

	/**
	 * Send a message to the front-end.
	 * @param msg The message to be sent.
	 */
	private sendMessage(msg: ResponseMessage) {
		if (this.isDisposed()) {
			this.logger.log('The Git Graph View has already been disposed, ignored sending "' + msg.command + '" message.');
		} else {
			// The automation server's timing tap: observes the exact traffic the webview receives.
			if (GitGraphView.automationTap !== null) {
				try {
					GitGraphView.automationTap(msg);
				} catch (_) { /* a tap must never break message delivery */ }
			}
			this.panel.webview.postMessage(msg).then(
				() => { },
				() => {
					if (this.isDisposed()) {
						this.logger.log('The Git Graph View was disposed while sending "' + msg.command + '" message.');
					} else {
						this.logger.logError('Unable to send "' + msg.command + '" message to the Git Graph View.');
					}
				}
			);
		}
	}

	/**
	 * Update the HTML document loaded in the Webview.
	 */
	/**
	 * One tick of the background change poll: read the repository's signature (the resolved hash
	 * of HEAD, and the names and hashes of every branch, tag, remote-tracking ref and stash) and
	 * compare it with the previous tick. The tick runs whether the view is visible or not - an
	 * inactive tab must not blind the poll, the change still has to invalidate the cache. A
	 * difference means the repository changed without the
	 * file watcher reporting it (dropped events, unusual filesystems), so the cached commit data
	 * is dropped and the view is asked to refresh — exactly what the watcher callback does. A NULL
	 * baseline (start, repository switch, or a watcher-handled change) is recorded without
	 * refreshing, and an unreadable repository keeps the previous baseline (its change, if any, is
	 * still detected by the next successful read).
	 */
	private async checkForBackgroundChanges() {
		const repo = this.currentRepo;
		// Runs hidden or visible: detection must never stop at a visibility gate, because the
		// change a commit makes while the view is a hidden tab still has to invalidate the commit
		// cache before the next show's soft refresh serves from it (a message sent to a destroyed
		// page is simply dropped - the invalidation, not the delivery, is what matters here).
		// Skip while a previous poll is still running (no re-entrant pileup) or while a Git Graph
		// action is actively mutating the repo (avoids reading half-finished ref states mid-action).
		// With `repository.autoRefresh` disabled there is no background detection at all: the poll
		// is the fallback for changes the file watcher missed, so it stands down with it.
		if (!getConfig().autoRefresh) return;
		if (repo === null || this.isDisposed() || this.backgroundCheckInFlight || this.repoFileWatcher.isMuted()) return;
		this.backgroundCheckInFlight = true;
		try {
			const signature = await this.dataSource.getRepoChangeSignature(repo);
			if (this.isDisposed() || repo !== this.currentRepo || this.repoFileWatcher.isMuted()) return; // the view moved on or an action started while reading
			if (signature === null) return; // momentarily unreadable (e.g. mid-rebase file churn): try again next tick
			if (this.lastRepoSignature !== null && signature !== this.lastRepoSignature) {
				this.logger.log('Background poll detected a repository change in ' + repo);
				this.clearCommitCache();
				this.sendMessage({ command: 'refresh' });
			}
			this.lastRepoSignature = signature;
		} catch (_) {
			// The repository is momentarily unreadable: try again next tick
		} finally {
			this.backgroundCheckInFlight = false;
		}
	}

	private update() {
		this.panel.webview.html = this.getHtmlForWebview();
	}

	/**
	 * The webview's runtime configuration: the subset of the Extension Settings the page runs on.
	 * Embedded into the generated HTML at page load, and sent to the already-loaded page with a
	 * `configChanged` message when a setting changes (see onDidChangeConfiguration).
	 */
	private getWebviewConfig(config: ReturnType<typeof getConfig>): GitGraphViewConfig {
		return {
			autoRefresh: config.autoRefresh,
			commitAuthors: config.commitAuthors,
			commitDetailsView: config.commitDetailsView,
			commitOrdering: config.commitOrder,
			confirmDataLoss: config.confirmDataLoss,
			contextMenuActionsVisibility: config.contextMenuActionsVisibility,
			customBranchGlobPatterns: config.customBranchGlobPatterns,
			customEmojiShortcodeMappings: config.customEmojiShortcodeMappings,
			customPullRequestProviders: config.customPullRequestProviders,
			dateFormat: config.dateFormat,
			dateType: config.dateType,
			defaultColumnVisibility: config.defaultColumnVisibility,
			enableLog: config.enableLog,
			stickyHeader: config.stickyHeader,
			dialogDefaults: config.dialogDefaults,
			enhancedAccessibility: config.enhancedAccessibility,
			fetchAndPrune: config.fetchAndPrune,
			fetchAndPruneTags: config.fetchAndPruneTags,
			fetchAvatars: config.fetchAvatars && this.extensionState.isAvatarStorageAvailable(),
			gerrit: config.gerrit,
			graph: config.graph,
			interfaceLanguage: config.interfaceLanguage,
			interfaceLanguageSetting: config.interfaceLanguageSetting,
			includeCommitsMentionedByReflogs: config.includeCommitsMentionedByReflogs,
			initialLoadCommits: config.initialLoadCommits,
			keybindings: config.keybindings,
			loadMoreCommits: config.loadMoreCommits,
			loadMoreCommitsAutomatically: config.loadMoreCommitsAutomatically,
			markdown: config.markdown,
			mobileAdaptation: config.mobileAdaptation,
			mute: config.muteCommits,
			showBodyInline: config.showCommitBodyInline,

			onlyFollowFirstParent: config.onlyFollowFirstParent,
			onRepoLoad: config.onRepoLoad,
			pullRequests: config.pullRequests,
			referenceLabels: config.referenceLabels,
			repoDropdownOrder: config.repoDropdownOrder,
			showCommitBodyInline: config.showCommitBodyInline,
			showRemoteBranches: config.showRemoteBranches,
			showRemoteHeads: config.showRemoteHeads,
			showStashes: config.showStashes,
			showTags: config.showTags,
			showUncommittedChanges: config.showUncommittedChanges,
			showUntrackedFiles: config.showUntrackedFiles,
			trackRemoteTags: config.trackRemoteTags
		};
	}

	/**
	 * Get the HTML document to be loaded in the Webview.
	 * @returns The HTML.
	 */
	private getHtmlForWebview() {
		const config = getConfig(), nonce = getNonce();
		// The automation shim's `eval` steps compile expressions at runtime, which the default
		// CSP forbids — so the automation packaging variant (the only build whose webview carries
		// the shim) also opts that page into 'unsafe-eval'. The default build stays strict.
		const automationShimJs = this.getAutomationShimScript();
		const initialState: GitGraphViewInitialState = {
			config: this.getWebviewConfig(config),
			lastActiveRepo: this.extensionState.getLastActiveRepo(),
			loadViewTo: this.loadViewTo,
			repos: this.repoManager.getRepos(),
			loadRepoInfoRefreshId: this.loadRepoInfoRefreshId,
			loadCommitsRefreshId: this.loadCommitsRefreshId,
			loadConfigRefreshId: this.loadConfigRefreshId,
			backend: describeCapabilities({ gitCliAvailable: !this.dataSource.isGitExecutableUnknown() }),
			restoredSnapshot: this.restoredSnapshot
		};
		this.lastSentInterfaceLanguage = initialState.config.interfaceLanguage;
		const globalState = this.extensionState.getGlobalViewState();
		const workspaceState = this.extensionState.getWorkspaceViewState();

		let body, numRepos = Object.keys(initialState.repos).length, colorVars = '', colorParams = '';
		for (let i = 0; i < initialState.config.graph.colours.length; i++) {
			colorVars += '--git-graph-color' + i + ':' + initialState.config.graph.colours[i] + '; ';
			colorParams += '[data-color="' + i + '"]{--git-graph-color:var(--git-graph-color' + i + ');} ';
		}

		// The view needs the engine or Git — either one is enough (the engine serves every read
		// in-process; Git serves everything through the CLI backend). The page below appears only
		// when neither is present. The Settings widget's backend section shows which is in use.
		if (this.dataSource.isGitExecutableUnknown() && !hasEngineForPlatform(this.extensionPath)) {
			body = `<body class="unableToLoad">
			<h2>${t('unableToLoadGitGraph')}</h2>
			<p class="unableToLoadMessage">${unableToFindGitMsg()}</p>
			</body>`;
		} else if (numRepos > 0) {
			const stickyClassAttr = initialState.config.stickyHeader ? ' class="sticky"' : '';
			body = `<body>
			<div id="view" tabindex="-1">
				<div id="headerRow"${stickyClassAttr}>
					<div id="controls">
						<span id="repoControl"><span id="repoControlLabel" class="unselectable"></span><div id="repoDropdown" class="dropdown"></div></span>
						<span id="branchControl"><span id="branchControlLabel" class="unselectable"></span><div id="branchDropdown" class="dropdown"></div></span>
						<span id="authorControl"><span id="authorControlLabel" class="unselectable"></span><div id="authorDropdown" class="dropdown"></div></span>

					<label id="showRemoteBranchesControl"><input type="checkbox" id="showRemoteBranchesCheckbox" tabindex="-1"><span class="customCheckbox"></span><span id="showRemoteBranchesLabel"></span></label>
					<span id="controlBtns">
						<div id="currentBtn"></div>
						<div id="findBtn"></div>
						<div id="filterBtn"></div>
						<div id="statisticsBtn"></div>
						<div id="terminalBtn"></div>
						<div id="settingsBtn"></div>
						<div id="fetchBtn"></div>
						<div id="refreshBtn"></div>
					</span>
					</div>
					<div id="pinnedControls" style="display:none">
						<span id="pinnedRowLabel" class="unselectable pinnedRowLabel"></span>
					</div>
				</div>
				<div id="conflictBanner" style="display:none"></div>
				<div id="content">
					<div id="commitGraph"></div>
					<div id="commitTable"></div>
				</div>
				<div id="footer"></div>
			</div>
			<script nonce="${nonce}">var initialState = ${encodeJsonForInlineScript(JSON.stringify(initialState))}, globalState = ${encodeJsonForInlineScript(JSON.stringify(globalState))}, workspaceState = ${encodeJsonForInlineScript(JSON.stringify(workspaceState))};</script>
			<script nonce="${nonce}">${automationShimJs}</script>
			<script nonce="${nonce}" src="${this.getMediaUri('vendor/markdown-it.min.js')}?v=${getMediaCacheVersion(this.extensionPath)}"></script>
			<script nonce="${nonce}" src="${this.getMediaUri('out.min.js')}?v=${getMediaCacheVersion(this.extensionPath)}"></script>
			</body>`;
		} else {
			body = `<body class="unableToLoad">
			<h2>${t('unableToLoadGitGraph')}</h2>
			<p class="unableToLoadMessage">${t('noReposWhenLastScanned')}</p>
			<p>${t('noReposHint', 'https://github.com/mhutchie/vscode-git-graph/wiki/Extension-Settings#max-depth-of-repo-search')}</p>
			<p><div id="rescanForReposBtn" class="roundedBtn" role="button" tabindex="0">${t('rescanForReposButton')}</div></p>
			<script nonce="${nonce}">(function(){
				var api = acquireVsCodeApi(), btn = document.getElementById('rescanForReposBtn');
				var rescan = function(){ api.postMessage({command: 'rescanForRepos'}); };
				btn.addEventListener('click', rescan);
				btn.addEventListener('keydown', function(e){ if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); rescan(); } });
			})();</script>
			</body>`;
		}
		this.isGraphViewLoaded =
			numRepos > 0 && (!this.dataSource.isGitExecutableUnknown() || hasEngineForPlatform(this.extensionPath));
		this.loadViewTo = null;
		this.restoredSnapshot = null;

		return `<!DOCTYPE html>
		<html lang="en">
			<head>
				<meta charset="UTF-8">
				<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${standardiseCspSource(this.panel.webview.cspSource)} 'unsafe-inline'; script-src 'nonce-${nonce}'${automationShimJs !== '' ? " 'unsafe-eval'" : ''}; img-src data:;">
				<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
				<link rel="stylesheet" type="text/css" href="${this.getMediaUri('out.min.css')}?v=${getMediaCacheVersion(this.extensionPath)}">
				<title>Git Graph</title>
				<style>body{${colorVars}} ${colorParams}</style>
			</head>
			${body}
		</html>`;
	}


	/* Pull Request Methods */

	/**
	 * Get the pull/merge requests of a repository's GitHub/GitLab remote. Degrades to NULL
	 * whenever the integration is disabled or no remote is hosted on GitHub or GitLab - logging
	 * the reason, so missing badges are diagnosable in the extension's output channel.
	 * @param repo The path of the repository.
	 * @returns The remote and its pull requests, or NULL when unavailable.
	 */
	private async fetchPullRequests(repo: string): Promise<{ name: string, url: string, prs: PullRequestInfo[], complete: boolean } | null> {
		if (!getConfig().pullRequests.enabled) return null;
		try {
			const remotes = parseGitRemoteVerbose(await this.dataSource.gitOutput(['remote', '-v'], repo, (stdout) => stdout));
			const remote = selectRemote(remotes);
			if (remote === null) {
				this.logger.log('Pull requests unavailable: no remote of the repository is hosted on GitHub or GitLab');
				return null;
			}
			const prs = await this.pullRequests.getPullRequests(remote.url);
			if (prs === null) {
				this.logger.log('Pull requests unavailable: the GitHub/GitLab request for ' + remote.url + ' failed');
			} else {
				this.logger.log('Pull requests of ' + remote.url + ': ' + prs.prs.length + ' request(s)' + (prs.complete ? '' : ' (list truncated by the pagination cap)'));
			}
			// A failed request knows nothing about the remote's list: it must not be reported as
			// complete, or the empty list would prune every fetched pull request ref
			return { name: remote.name, url: remote.url, prs: prs === null ? [] : prs.prs, complete: prs !== null && prs.complete };
		} catch (error) {
			this.logger.log('Pull requests unavailable: ' + (error instanceof Error ? error.message : String(error)));
			return null;
		}
	}

	/**
	 * Fetch the head commits of the still-open pull requests into the repository (under
	 * refs/remotes/&lt;remote&gt;/prs/), so that pull requests opened from a fork appear in the
	 * Git Graph View with their commits, and prune the refs of pull requests that closed since.
	 * The fetched refs trip the RepoFileWatcher, which refreshes the view with the new commits.
	 * @param repo The path of the repository.
	 * @param remote The remote whose pull requests were loaded (see fetchPullRequests).
	 */
	private async fetchPullRequestHeadRefs(repo: string, remote: { name: string, url: string, prs: PullRequestInfo[], complete: boolean }) {
		try {
			const refspecs = buildPullRequestHeadRefspecs(remote.name, parseRemoteUrl(remote.url), remote.prs);
			const existing = await this.dataSource.gitOutput(['for-each-ref', '--format=%(refname)', 'refs/remotes/' + remote.name + '/prs/'], repo, (stdout) => stdout.split('\n').filter((line) => line !== ''));
			let pruned = 0;
			for (const ref of findStalePullRequestRefs(existing, remote.name, remote.prs, remote.complete)) {
				await this.dataSource.gitOutput(['update-ref', '-d', ref], repo, () => null);
				pruned++;
			}
			if (refspecs.length > 0) {
				await this.dataSource.gitOutput(['fetch', '--no-tags', remote.name, ...refspecs], repo, () => null);
				this.logger.log('Fetched the head commits of ' + refspecs.length + ' open pull request(s) into refs/remotes/' + remote.name + '/prs/');
			}
			if (pruned > 0) this.logger.log('Pruned ' + pruned + ' pull request ref(s) that are no longer open');
		} catch (error) {
			this.logger.log('Fetching the pull request head refs failed: ' + (error instanceof Error ? error.message : String(error)));
		}
	}


	/**
	 * Save the `git-graph-rs.interfaceLanguage` setting to the Global User Settings. The
	 * onDidChangeConfiguration listener reloads the Git Graph View, which re-renders the webview
	 * with the new language (the settings page is restored from the persisted webview state).
	 * @param language The interface language.
	 * @returns The ErrorInfo of the failure (NULL => saved successfully).
	 */
	private async setInterfaceLanguage(language: 'auto' | 'en' | 'zh-cn'): Promise<ErrorInfo> {
		if (language !== 'auto' && language !== 'en' && language !== 'zh-cn') return t('interfaceLanguageInvalid');
		try {
			await vscode.workspace.getConfiguration('git-graph-rs').update('interfaceLanguage', language, vscode.ConfigurationTarget.Global);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			this.logger.log('Saving the interface language failed: ' + message);
			return message;
		}
		return null;
	}

	/**
	 * Save a Global (User) Setting on behalf of the Settings Widget. Only the settings named by
	 * WRITABLE_GLOBAL_SETTINGS can be written, and only with a value their validator accepts.
	 * The onDidChangeConfiguration listener reloads the Git Graph View, which re-renders the webview
	 * with the new value (the settings page is restored from the persisted webview state).
	 * @param setting The key of the setting, relative to the `git-graph-rs` section.
	 * @param value The new value of the setting.
	 * @param previousValue What the widget last rendered for the setting; for 'commitAuthors'
	 * this is the list the user saw and edited, and the authoritative answer to "which identities
	 * did the list govern" (the host's own configuration read can lag the editor's write).
	 * @returns The ErrorInfo of the failure (NULL => saved successfully).
	 */
	private async setGlobalSetting(setting: string, value: any, previousValue?: any): Promise<ErrorInfo> {
		const isValid = Object.prototype.hasOwnProperty.call(WRITABLE_GLOBAL_SETTINGS, setting)
			? WRITABLE_GLOBAL_SETTINGS[setting]
			: null;
		if (isValid === null) {
			this.logger.log('Rejected a request to save the setting "' + setting + '" (not a writable Global Setting).');
			return t('settingNotWritable', setting);
		}
		if (!isValid(value)) {
			return t('settingValueInvalid', setting);
		}
		// The identities the list held before this save: emptying the list only clears a global
		// identity the list governed (the deleted identity itself) or one Git Graph wrote - a
		// foreign identity that never appeared in the list is confirmed first. The widget's
		// rendered list is the source of truth; the host's configuration read is the fallback.
		const previousAuthors = setting === 'commitAuthors'
			? (Array.isArray(previousValue) ? previousValue : getConfig().commitAuthors)
			: [];
		try {
			await vscode.workspace.getConfiguration('git-graph-rs').update(setting, value, vscode.ConfigurationTarget.Global);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			this.logger.log('Saving the setting "' + setting + '" failed: ' + message);
			// A window that outlived an extension install/update still holds the configuration
			// registry of the old version, so VS Code rejects writes of settings only the new
			// version registers ("... is not a registered configuration"). That state clears
			// with the next window reload, which only the user can perform.
			if (/is not a registered configuration/i.test(message)) {
				return t('settingSaveNeedsReload', setting);
			}
			return message;
		}
		if (setting === 'commitAuthors' && this.currentRepo !== null && Array.isArray(value)) {
			if (value.length > 0) {
				await this.applyDefaultGlobalAuthor(this.currentRepo, value);
			} else {
				await this.clearGlobalAuthor(this.currentRepo, previousAuthors);
			}
		}
		return null;
	}

	/**
	 * Default the global author to the FIRST author identity whenever the global Git
	 * configuration matches none of the configured identities, so repositories following the
	 * global configuration always have a well-defined author. The user can change the global
	 * author at any time in the Author Identities list (the check button materialises it the
	 * same way). Only an identity Git Graph wrote itself (or an unset configuration) is
	 * replaced without asking; a foreign identity the user configured outside of Git Graph is
	 * confirmed before it is overwritten - the extension must not quietly rewrite config it
	 * does not own. Failures are logged and ignored: the list itself was saved successfully.
	 * @param repo The path of the repository open in the view (the working directory of the Git invocation).
	 * @param authors The saved author identities.
	 */
	private async applyDefaultGlobalAuthor(repo: string, authors: ReadonlyArray<{ name: string, email: string }>) {
		const global = await this.dataSource.getGlobalUserDetails(repo).catch(() => null);
		if (global === null) return;
		const decision = resolveGlobalAuthorWriteAction(authors, global, this.extensionState.getGlobalAuthorWritten());
		if (decision.action === 'none' || decision.author === null) return;
		const author = decision.author;
		if (decision.action === 'confirmOverwrite') {
			const overwrite = await vscode.window.showInformationMessage(
				t('globalAuthorTakeOverConfirm', formatGlobalAuthor(global), formatGlobalAuthor(author)),
				{ modal: true },
				t('globalAuthorTakeOverButton', formatGlobalAuthor(author))
			);
			if (overwrite !== t('globalAuthorTakeOverButton', formatGlobalAuthor(author))) return; // the existing identity stays
		}
		const nameError = await this.dataSource.setConfigValue(repo, GitConfigKey.UserName, author.name, GitConfigLocation.Global);
		const emailError = await this.dataSource.setConfigValue(repo, GitConfigKey.UserEmail, author.email, GitConfigLocation.Global);
		if (nameError !== null || emailError !== null) {
			this.logger.log('Defaulting the global author to the first author identity failed: ' + (nameError ?? emailError));
		} else {
			// The write succeeded: the identity is now Git Graph's own to manage (and to undo)
			this.extensionState.setGlobalAuthorWritten({ name: author.name, email: author.email });
		}
		// The global Git configuration changed, which the repository's `.git/config` watcher
		// cannot see: drop the cached config data so the next load reflects it
		this.dataSource.invalidateConfigCache(repo);
	}

	/**
	 * Clear the global author (user.name/user.email of the global Git configuration) after the
	 * last author identity was deleted from the list: an empty list means there is no global
	 * author, rather than the deleted identity silently remaining what repositories without
	 * their own selection commit with. Committing must then FAIL until the user configures an
	 * identity again, so user.useConfigOnly forbids Git's fallback of fabricating an address
	 * from the operating system account: a commit without user.name/user.email dies with Git's
	 * "Please tell me who you are" instead of recording an invented author. The guard is left
	 * in place when an identity is later re-added - with an identity configured it is inert.
	 *
	 * Only an identity the list governed (held it before the emptying save) or one Git Graph
	 * wrote itself (tracked in the extension state) is cleared as a side effect of emptying
	 * the list; a foreign identity that never appeared in the list is confirmed before it is
	 * removed - and when it is kept, nothing is written at all. Failures are logged and
	 * ignored: the list itself was saved successfully.
	 * @param repo The path of the repository open in the view (the working directory of the Git invocation).
	 * @param previousAuthors The identities the list held before it was emptied.
	 */
	private async clearGlobalAuthor(repo: string, previousAuthors: ReadonlyArray<{ name: string, email: string }>) {
		const global = await this.dataSource.getGlobalUserDetails(repo).catch(() => null);
		const decision = resolveGlobalAuthorClearAction(global, this.extensionState.getGlobalAuthorWritten(), previousAuthors);
		// A decision other than 'none' implies an identity is configured (resolveGlobalAuthorClearAction
		// answers 'none' for an unset configuration), but the compiler cannot see through it: narrow here.
		if (decision === 'none' || global === null) return;
		if (decision === 'confirmClear') {
			const remove = await vscode.window.showInformationMessage(
				t('globalAuthorRemoveConfirm', formatGlobalAuthor(global)),
				{ modal: true },
				t('globalAuthorRemoveButton', formatGlobalAuthor(global))
			);
			if (remove !== t('globalAuthorRemoveButton', formatGlobalAuthor(global))) return; // the foreign identity stays
		}
		const guardError = await this.dataSource.setConfigValue(repo, GitConfigKey.UseConfigOnly, 'true', GitConfigLocation.Global);
		const nameError = global !== null && global.name !== null ? await this.dataSource.unsetConfigValue(repo, GitConfigKey.UserName, GitConfigLocation.Global) : null;
		const emailError = global !== null && global.email !== null ? await this.dataSource.unsetConfigValue(repo, GitConfigKey.UserEmail, GitConfigLocation.Global) : null;
		if (guardError !== null || nameError !== null || emailError !== null) {
			this.logger.log('Clearing the global author after the identity list was emptied failed: ' + (guardError ?? nameError ?? emailError));
		} else {
			this.extensionState.setGlobalAuthorWritten(null);
		}
		// The global Git configuration changed, which the repository's `.git/config` watcher
		// cannot see: drop the cached config data so the next load reflects it
		this.dataSource.invalidateConfigCache(repo);
	}

	/* Uncommitted Changes Follow-up */

	/**
	 * Complete a `loadCommits` request that was already answered without waiting for the
	 * uncommitted changes status (a `git status` that can be slow on large working trees, so it's
	 * deliberately excluded from the initial response). Fetches the status and sends the final
	 * `loadCommits` response marked `uncommittedPending: false`, prepending the synthetic
	 * "Uncommitted Changes" row to the SAME commit list already sent when there are uncommitted
	 * changes, so no Git commands (log/refs) are re-run. The Git Graph View keeps the previously
	 * rendered row (with its stale count) until this response arrives, so the row never flickers
	 * away and back on a refresh - only its count is updated.
	 *
	 * The count goes through `UncommittedCountStabiliser`: a positive count is sent at once, while
	 * a zero that would remove the row is re-checked across a 5 second window first and a failed
	 * status read is not sent at all, so the row's PRESENCE never flickers - only its number ever
	 * changes in place, and a genuine zero removes it 5 seconds after it was first read.
	 * @param msg The original `loadCommits` request message.
	 * @param commitData The commit data already sent in the initial response.
	 * @param gerritStates The Gerrit states already sent in the initial response (unaffected by this follow-up).
	 */
	private async sendUncommittedChangesFollowUp(msg: RequestLoadCommits, commitData: GitCommitData, gerritStates: GerritChangeState[] | null = null) {
		// Match dataSource.getCommits: only prepend the row when HEAD is among the loaded commits
		// (with a filter or cutoff excluding HEAD, the row would have no parent in the graph).
		if (!getConfig().showUncommittedChanges || commitData.head === null || commitData.error !== null) return;
		if (!commitData.commits.some((commit) => commit.hash === commitData.head)) return;

		let numUncommittedChanges = await this.readUncommittedChanges(msg.repo);
		// The confirm loop is bounded: a status read that keeps failing (or zeros that keep racing
		// new reads) gives up after twice the confirm window, leaving the row at its last delivered
		// state for the next refresh to settle
		let attemptsLeft = Math.ceil((2 * GitGraphView.UNCOMMITTED_ZERO_CONFIRM_MS) / GitGraphView.UNCOMMITTED_RECHECK_MS);
		while (true) {
			if (this.isDisposed() || this.loadCommitsRefreshId !== msg.refreshId || (this.currentRepo !== null && msg.repo !== this.currentRepo)) return; // superseded by a newer load request or repo switch

			if (msg.hard === true) {
				// A hard refresh wiped the view (the row included) before this pipeline started, so
				// there is no rendered row whose disappearance needs stabilising: deliver the reading
				// directly, and give up on a read that fails
				if (numUncommittedChanges === null) return;
				this.sendUncommittedChangesResponse(msg, commitData, gerritStates, numUncommittedChanges);
				this.uncommittedStabiliser.delivered(numUncommittedChanges);
				return;
			}

			const outcome = this.uncommittedStabiliser.observe(numUncommittedChanges, Date.now());
			if ('recheckAfterMs' in outcome) {
				if (--attemptsLeft < 0) return;
				await new Promise((resolve) => setTimeout(resolve, outcome.recheckAfterMs));
				numUncommittedChanges = await this.readUncommittedChanges(msg.repo);
				continue;
			}

			this.sendUncommittedChangesResponse(msg, commitData, gerritStates, outcome.send);
			this.uncommittedStabiliser.delivered(outcome.send);
			return;
		}
	}

	/**
	 * Send the final `loadCommits` response of the uncommitted changes follow-up: the commit list
	 * of the initial response, prepended with the synthetic "Uncommitted Changes" row above HEAD
	 * when (and only when) there are uncommitted changes.
	 * @param msg The original `loadCommits` request message.
	 * @param commitData The commit data already sent in the initial response.
	 * @param gerritStates The Gerrit states already sent in the initial response (resent verbatim).
	 * @param numUncommittedChanges The confirmed number of uncommitted changes.
	 */
	private sendUncommittedChangesResponse(msg: RequestLoadCommits, commitData: GitCommitData, gerritStates: GerritChangeState[] | null, numUncommittedChanges: number) {
		const head = commitData.head;
		if (head === null) return;
		this.sendMessage({
			command: 'loadCommits',
			refreshId: msg.refreshId,
			onlyFollowFirstParent: msg.onlyFollowFirstParent,
			gerritStates: gerritStates,
			// The exact count, so the view can keep the row rendered (and update its number in
			// place) even across responses whose commit list doesn't carry the row
			uncommittedCount: numUncommittedChanges,
			commits: numUncommittedChanges > 0
				? [{
					hash: UNCOMMITTED,
					parents: [head],
					author: '*',
					email: '',
					date: Math.round(Date.now() / 1000),
					message: t('uncommittedChangesRow', numUncommittedChanges),
					heads: [],
					tags: [],
					remotes: [],
					stash: null
				}, ...commitData.commits]
				: commitData.commits,
			head: commitData.head,
			tags: commitData.tags,
			branches: commitData.branches ?? null,
			moreCommitsAvailable: commitData.moreCommitsAvailable,
			error: null
		});
	}

	/**
	 * Read the number of uncommitted changes of a repository.
	 * @param repo The path of the repository.
	 * @returns The number of uncommitted changes, or NULL when the status could not be read (which
	 *          must be treated as "unknown", never as "0": a momentarily failing status scan is
	 *          exactly how the "Uncommitted Changes" row used to vanish and come back).
	 */
	private async readUncommittedChanges(repo: string): Promise<number | null> {
		try {
			return await this.dataSource.getUncommittedChanges(repo);
		} catch (error) {
			this.logger.logError('Failed to read the uncommitted changes of ' + repo + ': ' + error);
			return null;
		}
	}

	/* Gerrit Methods */

	/**
	 * Enable or disable the fetching of Gerrit change refs of a repository (the checkbox of the
	 * Repository Settings). Enabling marks the repository's Gerrit data stale, so the very next
	 * load runs the fetch pipeline (ls-remote probe, targeted fetch, prune, meta parsing).
	 * Disabling deletes ALL locally fetched change refs (`refs/remotes/<gerrit.remote>/changes/*`)
	 * with one batched `git update-ref --stdin` command, so the change commits leave the graph and
	 * nothing is re-fetched until the integration is enabled again.
	 */
	private async gerritSetFetchRefs(msg: RequestGerritSetFetchRefs): Promise<ResponseMessage> {
		if (msg.enabled) {
			this.gerritStaleRepos.add(msg.repo);
			this.clearCommitCache();
			return { command: 'gerritSetFetchRefs', error: null, enabled: true, cleared: 0 };
		}
		const { error, cleared } = await this.dataSource.gerrit.clearLocalChanges(msg.repo, getConfig().gerrit.remote);
		if (error === null) {
			// The change refs are gone: drop everything derived from them
			this.gerritCache.delete(msg.repo);
			this.gerritStaleRepos.delete(msg.repo);
			this.clearCommitCache();
			this.logger.log('Deleted ' + cleared + ' Gerrit change refs from ' + msg.repo);
		} else {
			this.logger.log('Deleting the Gerrit change refs of ' + msg.repo + ' failed: ' + error);
		}
		return { command: 'gerritSetFetchRefs', error: error, enabled: false, cleared: cleared };
	}

	/**
	 * Drop every cached Gerrit change datum and mark all repositories stale (the fetch settings changed).
	 */
	private clearGerritCaches() {
		for (const repo of this.gerritCache.keys()) this.gerritStaleRepos.add(repo);
		this.gerritCache.clear();
		this.gerritFetches.clear();
		this.gerritCacheGeneration++;
	}

	/**
	 * Build a Gerrit cache entry from the locally cached change refs
	 * (`refs/remotes/<remote>/changes/*`) of a repository, WITHOUT any network access. This makes
	 * Gerrit data fetched previously available instantly (and offline), until the next refresh
	 * re-fetches it from the remote.
	 * @param repo The path of the repository.
	 * @param fetchLimit The fetch limit the entry is recorded under (the local refs were fetched
	 * under the limit of the last fetch; the next online refresh aligns them with `fetchLimit`).
	 * @returns The cache entry, or NULL if the repository has no local change refs.
	 */
	private async buildLocalGerritEntry(repo: string, fetchLimit: number): Promise<GerritCacheEntry | null> {
		const config = getConfig().gerrit;
		const remote = config.remote, gerrit = this.dataSource.gerrit;
		try {
			const changes = new Map<number, number[]>();
			for (const ref of await gerrit.listLocalChangeRefs(repo, remote)) {
				const parsed = parseChangeRef(ref);
				if (parsed === null || parsed.meta || parsed.patchset === undefined) continue;
				const patchsets = changes.get(parsed.change);
				if (patchsets === undefined) changes.set(parsed.change, [parsed.patchset]);
				else if (!patchsets.includes(parsed.patchset)) patchsets.push(parsed.patchset);
			}
			if (changes.size === 0) return null;
			for (const patchsets of changes.values()) patchsets.sort((a, b) => a - b);

			// Both of these only read the local repository (git for-each-ref / git log / git config)
			const urlBase = await gerrit.getChangeUrlBase(repo, remote);
			const statesByChange = await gerrit.parseMetas(repo, remote, Array.from(changes.keys()), urlBase);
			const entry: GerritCacheEntry = { states: [], patchsets: new Map(), fetchLimit: fetchLimit };
			for (const [change, patchsets] of changes) {
				const state = statesByChange.get(change);
				if (state === undefined || state === null) continue; // meta ref not available locally
				entry.states.push(state);
				entry.patchsets.set(change, patchsets);
			}
			return entry.states.length > 0 ? entry : null;
		} catch (errorMessage) {
			this.logger.log('Building the Gerrit data from the local change refs failed: ' + errorMessage);
			return null;
		}
	}

	/**
	 * The Gerrit change refs injected into the commit graph: the latest patchset ref of every change
	 * the fetch limit selects (see `limitChangeStates`). The graph pins the injected commits onto
	 * the page, so each of them carries its badge whatever its age.
	 *
	 * A merged change is injected like any other: its patchset commit is usually already part of
	 * the target branch's history, but not necessarily on the page — the branch it was submitted to
	 * may not be shown (a remote-tracking branch ahead of the local one, say), or a cherry-pick /
	 * rebase submit strategy re-hashed it. Only the injected ref keeps its badge on screen then; a
	 * re-hashed patchset costs one leaf row next to the branch, which the badge accounts for.
	 * @param cache The cache entry of the repository.
	 * @param statusFilter The status filter of the repository.
	 */
	private gerritChangeRefs(cache: GerritCacheEntry, statusFilter: GerritStatusFilter): string[] {
		const remote = getConfig().gerrit.remote;
		const refs: string[] = [];
		for (const state of limitChangeStates(cache.states, statusFilter, cache.fetchLimit)) {
			const patchsets = cache.patchsets.get(state.change);
			if (patchsets === undefined) continue;
			refs.push('refs/remotes/' + remote + '/changes/' + changeShard(state.change) + '/' + state.change + '/' + patchsets[patchsets.length - 1]);
		}
		return refs;
	}

	/**
	 * The Gerrit states sent with a loaded page: every cached state, the event timelines riding
	 * along the DISPLAYED changes only — the `fetchLimit` most recent changes passing the status
	 * filter whose head commit is on the page (see `selectDisplayedChangeStates`; the Webview
	 * repeats this selection per render, so the badges it shows are exactly these). The states
	 * beyond them ride along LIGHT (without their event timelines): they let the Webview toggle
	 * the status filter and re-select instantly, and the timelines of a change that becomes
	 * visible arrive with the reload the toggle triggers.
	 * @param cache The cache entry of the repository.
	 * @param statusFilter The status filter of the repository.
	 * @param commitData The loaded page.
	 */
	private gerritPageStates(cache: GerritCacheEntry, statusFilter: GerritStatusFilter, commitData: GitCommitData): GerritChangeState[] {
		const onPage = new Set(commitData.commits.map((commit) => commit.hash));
		const displayed = new Set(selectDisplayedChangeStates(cache.states, statusFilter, cache.fetchLimit, (hash) => onPage.has(hash)).map((state) => state.change));
		return cache.states.map((state) => displayed.has(state.change) ? state : { ...state, events: [], eventsPending: true });
	}

	/**
	 * Load the page of a Gerrit-enabled `loadCommits` request, with the change refs the fetch limit
	 * selects injected: the number set is the number of badges shown. Refs equal to `previousRefs`
	 * reuse `previousCommitData` instead of reloading (the getCommits round-trip dominates the load
	 * time on large repositories).
	 * @param msg The `loadCommits` request message.
	 * @param cache The cache entry of the repository.
	 * @param previousRefs The change refs the previous page was loaded with (NULL => none).
	 * @param previousCommitData The previous page (NULL => none).
	 * @param deferRemoteRefs Skip the remote-tracking refs (see `sendRemoteRefsFollowUp`).
	 * @returns The refs the page was loaded with, the page, and the states to send with it.
	 */
	private async loadGerritPage(msg: RequestLoadCommits, cache: GerritCacheEntry, previousRefs: ReadonlyArray<string> | null, previousCommitData: GitCommitData | null, deferRemoteRefs: boolean): Promise<{ refs: string[], commitData: GitCommitData, states: GerritChangeState[] }> {
		const refs = this.gerritChangeRefs(cache, msg.gerritStatusFilter);
		const sameRefs = previousRefs !== null && previousRefs.length === refs.length && previousRefs.every((ref, i) => ref === refs[i]);
		const commitData = previousCommitData !== null && sameRefs
			? previousCommitData
			: await this.getCommitsCached(msg, refs, true, msg.hard, deferRemoteRefs);
		return { refs: refs, commitData: commitData, states: this.gerritPageStates(cache, msg.gerritStatusFilter, commitData) };
	}

	/**
	 * Load the Gerrit change states of a repository (its cache entry, which `loadGerritPage` selects
	 * the displayed changes from): serve the cache when it is fresh, and run the fetch pipeline
	 * (reusing an in-progress fetch) when a refresh is required. Any failure degrades to the
	 * previously cached data (or NULL, the plain view without Gerrit data).
	 *
	 * The remote is contacted ONLY for a repository marked stale (the user fetched from the remote,
	 * enabled the integration, or changed its fetch settings) — a plain view load or a hard refresh
	 * re-reads the LOCAL change refs and metas and never touches the network.
	 * @param repo The path of the repository.
	 * @param statusFilter The status filter of the repository.
	 * @param fetchLimit The fetch limit to select the changes under; a cache built under a
	 *                   different limit is refreshed, because the fetched set of changes differs.
	 * @param rebuildFromLocal Whether the cache must be re-derived from the local change refs
	 *                        (a hard refresh: the repository may have changed behind the cache's
	 *                        back, e.g. a fetch run from a terminal).
	 */
	private async loadGerritData(repo: string, statusFilter: GerritStatusFilter, fetchLimit: number, rebuildFromLocal: boolean): Promise<GerritCacheEntry | null> {
		let cache = this.gerritCache.get(repo) || null;
		if (cache === null || rebuildFromLocal) {
			// No cached data (e.g. the extension just started), or a hard refresh: (re)build the cache
			// from the locally cached change refs, WITHOUT any network access, so the Gerrit data is
			// displayed instantly and works offline
			cache = await this.buildLocalGerritEntry(repo, fetchLimit);
			if (cache !== null) this.gerritCache.set(repo, cache);
			else this.gerritCache.delete(repo); // a hard rebuild that found no local change refs: the old entry (if any) refers to now-dead refs, and serving it again would make the next load fail on them
		}
		if (this.gerritStaleRepos.has(repo) || cache === null || cache.fetchLimit !== fetchLimit) {
			// Reuse a fetch that is already in progress for this repository. Whether its outcome
			// clears the stale flag is decided inside, under the generation the fetch captured —
			// a fetch superseded by a settings change must leave the flag set so the next load
			// re-fetches under the new settings.
			let fetch = this.gerritFetches.get(repo);
			if (fetch === undefined) {
				fetch = this.fetchGerritChanges(repo, fetchLimit, statusFilter).then((entry) => {
					// Only unregister THIS fetch: a fetch settling after the settings change
					// cleared the map (or after a newer fetch replaced it there) must not drop
					// the newer registration.
					if (this.gerritFetches.get(repo) === fetch) this.gerritFetches.delete(repo);
					return entry;
				});
				this.gerritFetches.set(repo, fetch);
			}
			const fetched = await fetch;
			if (fetched !== null) {
				cache = fetched;
			} // on failure, fall back to the local cache (if any) and keep the stale flag so the next load retries the fetch
		}
		return cache;
	}

	/**
	 * Run the Gerrit refresh pipeline: ls-remote probe, targeted fetch, prune and meta parsing.
	 * The unfiltered result is stored in the Gerrit cache of the repository.
	 * @param repo The path of the repository.
	 * @param fetchLimit How many of the most recent changes PASSING the status filter are displayed
	 *                   (the repository's own limit, or the `gerrit.fetchLimit` Extension Setting
	 *                   when it has none).
	 * @param statusFilter The status filter the displayed changes are selected under: the sampling
	 *                     window deepens while fewer than `fetchLimit` sampled changes pass it (see
	 *                     `nextGerritSampleWindow`), because a change's status is only known once
	 *                     its NoteDb meta has been fetched and parsed.
	 * @returns The cache entry, or NULL if the pipeline failed (the previously cached data is kept).
	 */
	private async fetchGerritChanges(repo: string, fetchLimit: number, statusFilter: GerritStatusFilter): Promise<GerritCacheEntry | null> {
		const config = getConfig().gerrit, generation = this.gerritCacheGeneration;
		const remote = config.remote, gerrit = this.dataSource.gerrit;
		try {
			const remoteChanges = await gerrit.listRemoteChanges(repo, remote);
			if (remoteChanges.size === 0 && (await gerrit.listLocalChangeRefs(repo, remote)).length > 0) {
				// ls-remote returned nothing while local change refs exist: the remote is unreachable
				// (a timeout resolves with an empty map). Fail, so the previously cached (or locally
				// rebuilt) Gerrit data keeps being displayed instead of an empty view.
				this.logger.log('Gerrit ls-remote returned no changes while local change refs exist (remote unreachable?), keeping the local Gerrit data.');
				return null;
			}
			const entry: GerritCacheEntry = { states: [], patchsets: new Map(), fetchLimit: fetchLimit };
			if (remoteChanges.size > 0) {
				// Resolve the change URL base concurrently with the fetch (it doesn't depend on it)
				const urlBasePromise = gerrit.getChangeUrlBase(repo, remote);
				// The sampling window deepens adaptively: the most recent `fetchLimit * FACTOR` changes
				// are fetched first, and while fewer than `fetchLimit` of them pass the status filter,
				// the window doubles (up to FACTOR_MAX, or the remote's end). Each round only pays for
				// the changes newly inside the window - already-sampled changes are neither re-fetched
				// nor re-parsed (their metas are served from the hash-keyed meta cache).
				let window = Math.min(remoteChanges.size, fetchLimit * GERRIT_FETCH_WINDOW_FACTOR);
				// A filter with every status disabled can never reach the target: deepening would run
				// to the cap for nothing
				const filterPassesAnything = statusFilter.new || statusFilter.merged || statusFilter.abandoned || statusFilter.wip;
				while (true) {
					const delta = new Map<number, number[]>();
					for (const [change, patchsets] of limitChanges(remoteChanges, window)) {
						if (!entry.patchsets.has(change)) delta.set(change, patchsets);
					}
					const fetchError = await gerrit.fetchChanges(repo, remote, buildFetchRefspecs(delta, remote, 'latest'));
					if (fetchError !== null) {
						this.logger.log('Gerrit fetch failed: ' + fetchError);
						return null;
					}
					// Parse the NoteDb meta histories of the delta concurrently: a single Git command
					// resolves every meta ref hash (so unchanged metas are served from the cache), and
					// the remaining histories are parsed by a pool of concurrent Git commands
					const urlBase = await urlBasePromise;
					const statesByChange = await gerrit.parseMetas(repo, remote, Array.from(delta.keys()), urlBase);
					for (const [change, patchsets] of delta) {
						const state = statesByChange.get(change);
						if (state === undefined || state === null) continue; // meta ref not available locally
						entry.states.push(state);
						entry.patchsets.set(change, patchsets);
					}
					const next = filterPassesAnything
						? nextGerritSampleWindow(window, filterChangeStates(entry.states, statusFilter).length, fetchLimit, remoteChanges.size)
						: null;
					if (next === null) break;
					window = next;
				}
				const pruneError = await gerrit.pruneLocalChanges(repo, remote, Array.from(entry.patchsets.keys()));
				if (pruneError !== null) this.logger.log('Gerrit ref pruning failed (stale change refs may accumulate): ' + pruneError);
			}
			// Only cache the result if the fetch settings didn't change while the pipeline was
			// running; the stale flag clears under the same contract — a fetch superseded by a
			// settings change must leave the repository stale so the next load re-fetches under
			// the new settings instead of serving the pre-change data as fresh.
			if (generation === this.gerritCacheGeneration) {
				this.gerritCache.set(repo, entry);
				this.gerritStaleRepos.delete(repo);
			}
			return entry;
		} catch (errorMessage) {
			this.logger.log('Fetching the Gerrit changes failed: ' + errorMessage);
			return null;
		}
	}

	/**
	 * The fetch limit a `loadCommits` request displays the Gerrit changes under (the `limit`
	 * most recent changes passing the status filter): the repository's own limit from the
	 * Repository Settings, or the `gerrit.fetchLimit` Extension Setting when it has none (NULL).
	 * A value from the untrusted webview outside 1..10000 is treated as NULL.
	 */
	private gerritFetchLimitOf(msg: RequestLoadCommits): number {
		const limit = msg.gerritFetchLimit;
		return typeof limit === 'number' && Number.isInteger(limit) && limit >= 1 && limit <= 10000 ? limit : getConfig().gerrit.fetchLimit;
	}

	/**
	 * Complete an asynchronous Gerrit load started by a `loadCommits` request that was already
	 * answered with the branch graph (marked `gerritPending`), and send the remaining
	 * `loadCommits` responses once the fresh Gerrit data is available. The update is delivered in
	 * stages, so each part of the view refreshes as soon as its data is ready:
	 *  1. badges: the graph, updated with the change refs of the fresh states, together with the
	 *     light part of the states (everything the badges show) — no event timelines yet;
	 *  2. review information: the full states (with the event timelines), on the now unchanged
	 *     graph — they only reach the review dialog a badge click opens, so they arrive last.
	 * A response is skipped when a newer load request supersedes it (the Git Graph View also
	 * guards this by the refresh id).
	 * @param msg The original `loadCommits` request message.
	 * @param previousRefs The change refs the pending response was rendered with (NULL => none).
	 * @param pendingCommitData The commit data already sent in the pending response.
	 * @returns What the caller's final follow-up must build on: the Gerrit states the last sent
	 *          response carried (NULL when the pipeline failed or was superseded), and the commit
	 *          data of that response — which stage 1 may have reloaded with fresher change refs
	 *          than `pendingCommitData`.
	 */
	private async loadCommitsGerritFollowUp(msg: RequestLoadCommits, previousRefs: string[] | null, pendingCommitData: GitCommitData): Promise<{ states: GerritChangeState[] | null, commitData: GitCommitData }> {
		const cache = await this.loadGerritData(msg.repo, msg.gerritStatusFilter, this.gerritFetchLimitOf(msg), msg.hard === true);
		if (this.loadCommitsRefreshId !== msg.refreshId) return { states: null, commitData: pendingCommitData }; // superseded by a newer load request

		if (cache === null) {
			// The Gerrit pipeline failed: degrade to the plain view (as before)
			await this.sendGerritLoadStage(msg, null, pendingCommitData);
			return { states: null, commitData: pendingCommitData };
		}

		// Stage 1 (badges): the page loaded with the change refs filling the badge slots, and the
		// light part of the states — everything the badges render. A change refs list identical
		// to the one already rendered keeps the current graph, skipping the getCommits round-trip
		// (which dominates the load time on large repositories).
		const page = await this.loadGerritPage(msg, cache, previousRefs, pendingCommitData, false);
		if (this.loadCommitsRefreshId !== msg.refreshId) return { states: null, commitData: page.commitData }; // superseded by a newer load request
		await this.sendGerritLoadStage(msg, GitGraphView.lightGerritStates(page.states), page.commitData);

		// Stage 2 (review information): the event timelines arrive last, on the unchanged graph
		await this.sendGerritLoadStage(msg, page.states, page.commitData);
		return { states: page.states, commitData: page.commitData };
	}

	/**
	 * The states without their event timelines: everything the badges show, small enough to ride
	 * along the badge stage without delaying it. The timelines dominate the payload (each event
	 * carries the verbatim NoteDb record) and only the review dialog reads them.
	 */
	private static lightGerritStates(states: GerritChangeState[]): GerritChangeState[] {
		return states.map((state) => ({ ...state, events: [], eventsPending: true }));
	}

	/**
	 * Send one `loadCommits` response of the staged Gerrit follow-up: the given states on the given
	 * page (the Webview re-renders the graph only when the page differs from the rendered one).
	 *
	 * Every load defers the working-tree status scan (it costs seconds on a large working tree, and
	 * no stage of the Gerrit pipeline needs it): the responses are marked `uncommittedPending`, and
	 * the "Uncommitted Changes" row arrives with the final follow-up.
	 */
	private async sendGerritLoadStage(msg: RequestLoadCommits, states: GerritChangeState[] | null, commitData: GitCommitData): Promise<void> {
		this.sendMessage({
			command: 'loadCommits',
			refreshId: msg.refreshId,
			onlyFollowFirstParent: msg.onlyFollowFirstParent,
			gerritStates: states,
			uncommittedPending: true,
			...commitData
		});
	}

	/**
	 * Complete a `loadCommits` request whose first response was sent without the remote-tracking
	 * refs (a `refs/remotes/` scan that dominates the load time on repositories with many of them —
	 * Gerrit ones above all). Loads the complete data and sends a final `loadCommits` response
	 * carrying the remote branch pills, which the view merges into the already-rendered graph in
	 * place. Nothing is sent when the remote annotations did not change (the deferred load raced a
	 * warm cache, or the repository has no remote refs on screen) — the responses are idempotent.
	 * @param msg The original `loadCommits` request message.
	 * @param gerritRefs The Gerrit change refs of the initial response (NULL => Gerrit integration disabled).
	 * @param commitData The commit data already sent in the initial response.
	 * @param gerritStates The Gerrit states already sent in the initial response (resent verbatim,
	 *                    so the remote update never disturbs the rendered badges).
	 * @param deferUncommittedChanges Whether the "Uncommitted Changes" status is still pending (the
	 *                                response then keeps the row rendered with its stale count).
	 * @param forceFresh Bypass the commit cache, exactly as the initial response did (a hard refresh
	 *                    must not serve the follow-up a stale complete entry).
	 * @returns The complete commit data (the freshly loaded one, or `commitData` when nothing changed).
	 */
	private async sendRemoteRefsFollowUp(msg: RequestLoadCommits, gerritRefs: ReadonlyArray<string> | null, commitData: GitCommitData, gerritStates: GerritChangeState[] | null, deferUncommittedChanges: boolean, forceFresh: boolean): Promise<GitCommitData> {
		if (!msg.showRemoteBranches || commitData.error !== null) return commitData;
		const complete = await this.getCommitsCached(msg, gerritRefs, deferUncommittedChanges, forceFresh, false);
		if (this.isDisposed() || this.loadCommitsRefreshId !== msg.refreshId) return complete; // superseded by a newer load request

		if (remoteRefsFollowUpChanged(commitData, complete)) {
			this.sendMessage({
				command: 'loadCommits',
				refreshId: msg.refreshId,
				onlyFollowFirstParent: msg.onlyFollowFirstParent,
				gerritStates: gerritStates,
				...(deferUncommittedChanges ? { uncommittedPending: true } : {}),
				...complete
			});
			this.logger.log('Loaded the remote refs of ' + msg.repo + ' in a follow-up response');
		}
		return complete;
	}

	/**
	 * Load the commits of a `loadCommits` request, serving identical requests from the commit cache
	 * instead of re-running Git (see `commitCache`).
	 * @param msg The `loadCommits` request message.
	 * @param gerritRefs The Gerrit change refs allowed into the graph (NULL => Gerrit integration disabled).
	 * @param deferUncommittedChanges Skip computing the "Uncommitted Changes" row in the initial response.
	 * @param forceFresh Bypass the cache (forced refresh) and refresh the cached entry.
	 * @param deferRemoteRefs Skip the remote-tracking refs (see `sendRemoteRefsFollowUp`); a cached
	 *                        complete entry is served instead — deferral only pays when there is
	 *                        nothing complete to serve.
	 * @returns The commits in the repository.
	 */
	private rescheduleBackgroundPoll() {
		if (this.backgroundRefreshTimer !== null) {
			clearInterval(this.backgroundRefreshTimer);
			this.backgroundRefreshTimer = null;
		}
		if (this.isDisposed()) return;
		const intervalMs = this.panel.visible
			? GitGraphView.BACKGROUND_POLL_INTERVAL_MS
			: GitGraphView.BACKGROUND_POLL_HIDDEN_INTERVAL_MS;
		this.backgroundRefreshTimer = setInterval(() => void this.checkForBackgroundChanges(), intervalMs);
		if (typeof this.backgroundRefreshTimer.unref === 'function') this.backgroundRefreshTimer.unref();
	}

	private updateHiddenIdleReclaim() {
		if (this.hiddenIdleTimer !== null) {
			clearTimeout(this.hiddenIdleTimer);
			this.hiddenIdleTimer = null;
		}
		if (this.isDisposed() || this.panel.visible) return;
		this.hiddenIdleTimer = setTimeout(() => {
			this.hiddenIdleTimer = null;
			if (this.isDisposed() || this.panel.visible) return;
			// Reclaim cached commit pages and the warm native repo handle (packfile mmaps) after
			// the panel has been hidden for 30s; switching back re-opens the handle in ~1-3ms.
			this.clearCommitCache();
			if (this.currentRepo !== null) {
				this.dataSource.closeRepository(this.currentRepo);
			}
		}, GitGraphView.HIDDEN_IDLE_RECLAIM_MS);
		if (typeof this.hiddenIdleTimer.unref === 'function') this.hiddenIdleTimer.unref();
	}

	private clearCommitCache() {
		this.commitCache.clear();
		this.commitCacheSizes.clear();
	}

	private trimCommitCache() {
		let totalCommits = 0;
		for (const count of this.commitCacheSizes.values()) totalCommits += count;
		while (
			(this.commitCache.size > GitGraphView.COMMIT_CACHE_LIMIT || (this.commitCache.size > 1 && totalCommits > GitGraphView.COMMIT_CACHE_MAX_COMMITS))
		) {
			const oldestKey = this.commitCache.keys().next().value;
			if (oldestKey === undefined) break;
			this.commitCache.delete(oldestKey);
			totalCommits -= this.commitCacheSizes.get(oldestKey) ?? 0;
			this.commitCacheSizes.delete(oldestKey);
		}
	}

	private async getCommitsCached(msg: RequestLoadCommits, gerritRefs: ReadonlyArray<string> | null, deferUncommittedChanges: boolean, forceFresh: boolean, deferRemoteRefs: boolean = false): Promise<GitCommitData> {
		if (!forceFresh && deferRemoteRefs) {
			const complete = this.commitCache.get(this.commitsCacheKey(msg, gerritRefs, deferUncommittedChanges, false));
			if (complete !== undefined) return complete;
		}
		const key = this.commitsCacheKey(msg, gerritRefs, deferUncommittedChanges, deferRemoteRefs);
		if (!forceFresh) {
			const cached = this.commitCache.get(key);
			if (cached !== undefined) return cached;
		}
		const promise: Promise<GitCommitData> = this.dataSource.getCommits(msg.repo, msg.branches, msg.authors, msg.maxCommits, msg.showTags, msg.showRemoteBranches, msg.includeCommitsMentionedByReflogs, msg.onlyFollowFirstParent, msg.commitOrdering, msg.remotes, msg.hideRemotes, msg.stashes, gerritRefs, false, msg.filterPath === undefined ? null : msg.filterPath, deferUncommittedChanges, deferRemoteRefs, msg.showStashes).then((commitData) => {
			if (this.commitCache.get(key) === promise) {
				if (commitData.error !== null) {
					// Don't cache error results (they may be transient): allow the next call to retry
					this.commitCache.delete(key);
					this.commitCacheSizes.delete(key);
				} else {
					this.commitCacheSizes.set(key, commitData.commits.length);
					this.trimCommitCache();
				}
			}
			return commitData;
		}, (error) => {
			if (this.commitCache.get(key) === promise) {
				this.commitCache.delete(key);
				this.commitCacheSizes.delete(key);
			}
			throw error;
		});
		this.commitCache.set(key, promise);
		this.commitCacheSizes.delete(key);
		this.trimCommitCache();
		return promise;
	}

	/**
	 * The cache key of a `loadCommits` request: everything of the request that changes what Git
	 * returns (the deferral flags included — a deferred response is a strictly smaller answer).
	 */
	private commitsCacheKey(msg: RequestLoadCommits, gerritRefs: ReadonlyArray<string> | null, deferUncommittedChanges: boolean, deferRemoteRefs: boolean): string {
		return JSON.stringify([msg.repo, msg.branches, msg.authors, msg.maxCommits, msg.showTags, msg.showRemoteBranches, msg.includeCommitsMentionedByReflogs, msg.onlyFollowFirstParent, msg.commitOrdering, msg.remotes, msg.hideRemotes, msg.stashes, msg.showStashes, gerritRefs, msg.filterPath === undefined ? null : msg.filterPath, deferUncommittedChanges, deferRemoteRefs]);
	}

	/**
	 * Open this session's log file in an editor tab. The file starts empty on every activation, so
	 * what it shows is always the log of the current editor session.
	 */
	private async openLogFile(): Promise<string | null> {
		const logFile = this.logger.getLogFile();
		if (logFile === null) {
			return t('noLogRecorded');
		}
		try {
			const document = await vscode.workspace.openTextDocument(vscode.Uri.file(logFile));
			await vscode.window.showTextDocument(document, { preview: false });
			return null;
		} catch (error) {
			return error instanceof Error ? error.message : String(error);
		}
	}

	/* URI Manipulation Methods */

	/**
	 * Get a WebviewUri for a media file included in the extension.
	 * @param file The file name in the `media` directory.
	 * @returns The WebviewUri.
	 */
	private getMediaUri(file: string) {
		return this.panel.webview.asWebviewUri(this.getUri('media', file));
	}

	/**
	 * Get a File Uri for a resource file included in the extension.
	 * @param file The file name in the `resource` directory.
	 * @returns The Uri.
	 */
	private getResourcesUri(file: string) {
		return this.getUri('resources', file);
	}

	/**
	 * Get a File Uri for a file included in the extension.
	 * @param pathComps The path components relative to the root directory of the extension.
	 * @returns The File Uri.
	 */
	private getUri(...pathComps: string[]) {
		return vscode.Uri.file(path.join(this.extensionPath, ...pathComps));
	}


	/* Response Construction Methods */

	/**
	 * Send the known repositories to the front-end.
	 * @param repos The set of known repositories.
	 * @param loadViewTo What to load the view to.
	 */
	private respondLoadRepos(repos: GitRepoSet, loadViewTo: LoadGitGraphViewTo) {
		this.sendMessage({
			command: 'loadRepos',
			repos: repos,
			lastActiveRepo: this.extensionState.getLastActiveRepo(),
			loadViewTo: loadViewTo
		});
	}

	/**
	 * Apply a repository-set change to the loaded view: reload the page when the change crosses
	 * the empty/non-empty boundary, otherwise hand the new repo set to the webview in place.
	 * @param event The repository-set change.
	 */
	private handleReposChange(event: RepoChangeEvent) {
		const loadViewTo = event.loadRepo !== null ? { repo: event.loadRepo } : null;
		if ((event.numRepos === 0 && this.isGraphViewLoaded) || (event.numRepos > 0 && !this.isGraphViewLoaded)) {
			this.loadViewTo = loadViewTo;
			this.update();
		} else {
			this.respondLoadRepos(event.repos, loadViewTo);
		}
	}
}

/**
 * Standardise the CSP Source provided by Visual Studio Code for use with the Webview. It is idempotent unless called with http/https URI's, in which case it keeps only the authority portion of the http/https URI. This is necessary to be compatible with some web browser environments.
 * @param cspSource The value provide by Visual Studio Code.
 * @returns The standardised CSP Source.
 */
export function standardiseCspSource(cspSource: string) {
	if (cspSource.startsWith('http://') || cspSource.startsWith('https://')) {
		const pathIndex = cspSource.indexOf('/', 8), queryIndex = cspSource.indexOf('?', 8), fragmentIndex = cspSource.indexOf('#', 8);
		let endOfAuthorityIndex = pathIndex;
		if (queryIndex > -1 && (queryIndex < endOfAuthorityIndex || endOfAuthorityIndex === -1)) endOfAuthorityIndex = queryIndex;
		if (fragmentIndex > -1 && (fragmentIndex < endOfAuthorityIndex || endOfAuthorityIndex === -1)) endOfAuthorityIndex = fragmentIndex;
		return endOfAuthorityIndex > -1 ? cspSource.substring(0, endOfAuthorityIndex) : cspSource;
	} else {
		return cspSource;
	}
}
