// The `/index` suffix is deliberate: it pins the resolution to the barrel itself, so a stale
// `out/types.js`/`out/types.d.ts` left in `out/` by an older build (before the types moved into
// `src/types/`) can never shadow `out/types/index.js`. Requires `npm run compile-src`.
import * as GG from '../out/types/index'; // Import types from back-end

declare global {

	/* Visual Studio Code API Types */

	function acquireVsCodeApi(): {
		getState: () => WebViewState | null,
		postMessage: (message: GG.RequestMessage) => void,
		setState: (state: WebViewState) => void
	};

	/**
	 * The webview's single acquireVsCodeApi() instance, shared with the automation shim
	 * (resources/automation/shim.js): VS Code throws on a second acquisition, so whichever of
	 * the shim and the bundle acquires first publishes it here for the other. See web/utils.ts.
	 */
	interface Window {
		__ggVscodeApi?: ReturnType<typeof acquireVsCodeApi>;
	}


	/* State Types */

	type Config = GG.GitGraphViewConfig;

	const initialState: GG.GitGraphViewInitialState;
	const globalState: GG.DeepReadonly<GG.GitGraphViewGlobalState>;
	const workspaceState: GG.DeepReadonly<GG.GitGraphViewWorkspaceState>;

	type AvatarImageCollection = { [email: string]: string };

	interface ExpandedCommit {
		index: number;
		commitHash: string;
		commitElem: HTMLElement | null;
		compareWithHash: string | null;
		compareWithElem: HTMLElement | null;
		commitDetails: GG.GitCommitDetails | null;
		fileChanges: ReadonlyArray<GG.GitFileChange> | null;
		fileTree: FileTreeFolder | null;
		avatar: string | null;
		codeReview: GG.CodeReview | null;
		lastViewedFile: string | null;
		loading: boolean;
		/**
		 * TRUE once the entrance (fade-in) animation has played for this open commit. A CSS
		 * animation tied to `#cdv`'s connection to the document restarts whenever the element is
		 * disconnected and reconnected - which a table rebuild does even when the SAME element
		 * reference is carefully preserved and reinserted (see renderTable's cdvElem handling). Once
		 * `entered` is true, `renderCommitDetailsView` suppresses the animation via an inline style
		 * on every subsequent render of the same open commit, so a background refresh - however it
		 * happens to be implemented - can never make the panel visibly "flash" again.
		 */
		entered: boolean;
		/** Whether the message body is currently rendered as Markdown (vs. plain/inline-formatted) - only meaningful when `hasMarkdown()` offers the toggle at all. Defaults to TRUE (rendered). */
		showMarkdown: boolean;
		/**
		 * The deferred `+N/-M` line counts of the file list. The details arrive without them (every
		 * file costs two blob reads, which dominates the load of a many-file commit); the paths
		 * near the viewport are settled first and the rest are filled in by background batches.
		 */
		lineCounts: LineCountsState;
		/**
		 * List mode's display-ordered flat rows, cached for the windowed renderer (only the rows
		 * near the viewport exist in the DOM; spacers preserve the scroll geometry). Derived only
		 * from the tree model: reused across re-renders of the same open commit, dropped when the
		 * tree is replaced (a files-changed refresh) or a tree render releases it.
		 */
		fileListRows: FileListRow[] | null;
		/** The row range of list mode currently in the DOM, so a scroll only rebuilds on change. */
		fileListWindow: { start: number, end: number, filterQuery: string } | null;
		scrollTop: {
			summary: number,
			fileView: number
		};
		contextMenuOpen: {
			summary: boolean,
			fileView: number
		};
	}

	/** The deferred-counts state of an open Commit Details / Commit Comparison view. */
	interface LineCountsState {
		/** The paths whose counts have not been settled yet; null before the file list arrives. */
		pending: Set<string> | null;
		/** The paths already asked for, so a scroll never asks twice. */
		requested: Set<string>;
		/** The remaining paths, in list order, waiting for a background batch. */
		queue: string[];
		/** Read cursor into `queue` so pumping batches is O(1) instead of O(N) shift/splice. */
		queueIndex: number;
		/** Path → index into the file list, built once per file list. */
		byPath: Map<string, number> | null;
		/** True while a background batch is in flight. */
		chunkInFlight: boolean;
		/** The first path of the in-flight background batch, so scroll-triggered replies do not clear it. */
		chunkFirstPath: string | null;
		/** The debounce timer of a scroll-triggered viewport request. */
		scrollTimer: number;
		/** The delayed timer kicking off the first background line-counts batch. */
		chunkTimer: number;
	}

	interface WebViewState {
		readonly currentRepo: string;
		readonly currentRepoLoading: boolean;
		readonly gitRepos: GG.GitRepoSet;
		readonly gitBranches: ReadonlyArray<string>;
		readonly gitBranchHead: string | null;
		readonly gitConfig: GG.GitRepoConfig | null;
		readonly gitRemotes: ReadonlyArray<string>;
		readonly gitStashes: ReadonlyArray<GG.GitStash>;
		readonly gitTags: ReadonlyArray<string>;
		readonly commitHead: string | null;
		readonly currentBranches: string[] | null;
		readonly currentAuthors: string[] | null;
		readonly moreCommitsAvailable: boolean;
		readonly maxCommits: number;
		readonly onlyFollowFirstParent: boolean;
		readonly scrollTop: number;
		readonly findWidget: FindWidgetState;
		readonly settingsWidget: SettingsWidgetState;
		readonly commitPathFilter?: string | null; // only show commits that modified the file(s) at this path
		readonly compareSourceHash?: string | null; // the commit selected via "Select for Compare"
	}


	/* Commit Details / Comparison View File Tree Types */

	interface FileTreeFile {
		readonly type: 'file';
		readonly name: string;
		readonly index: number;
		reviewed: boolean;
	}

	interface FileTreeRepo {
		readonly type: 'repo';
		readonly name: string;
		readonly path: string;
	}

	interface FileTreeFolder {
		readonly type: 'folder';
		readonly name: string;
		readonly folderPath: string;
		readonly contents: FileTreeFolderContents;
		open: boolean;
		reviewed: boolean;
	}

	type FileTreeLeaf = FileTreeFile | FileTreeRepo;
	type FileTreeNode = FileTreeFolder | FileTreeLeaf;
	type FileTreeFolderContents = { [name: string]: FileTreeNode };

	/** One list-mode row: the file's leaf plus the path it displays (folders resolved into it). */
	interface FileListRow {
		relPath: string;
		leaf: FileTreeLeaf;
	}


	/* Dialog & ContextMenu shared base Target interfaces */

	const enum TargetType {
		Commit = 'commit',
		CommitDetailsView = 'cdv',
		Ref = 'ref',
		Repo = 'repo'
	}

	interface CommitOrRefTarget {
		type: TargetType.Commit | TargetType.Ref | TargetType.CommitDetailsView;
		elem: HTMLElement;
	}

	interface RepoTarget {
		type: TargetType.Repo;
	}

	interface CommitTarget extends CommitOrRefTarget {
		hash: string;
	}

	interface RefTarget extends CommitTarget {
		ref: string;
	}


	/* markdown-it (media/vendor/markdown-it.min.js, loaded before out.min.js - see
	   markdown-entry.js / package-markdown.js): a minimal hand-written ambient type covering only
	   the token shape `web/markdownRenderer.ts` actually consumes, not markdown-it's full public
	   surface. Verified against the real library (markdown-it 12.3.2, already vendored
	   transitively via @vscode/vsce) rather than assumed from documentation alone. */

	interface MarkdownItToken {
		readonly type: string;
		/** +1 = opening a container (e.g. `heading_open`), -1 = closing it, 0 = a leaf token. */
		readonly nesting: -1 | 0 | 1;
		/** The rendered tag this token corresponds to, e.g. `h1`, `p`, `ul`, `a` ('' for `inline`/`text`). */
		readonly tag: string;
		/** Present on `fence` (the code) and `inline` (the raw source text of the inline run). */
		readonly content: string;
		/** Only on `fence`: the info string after the opening \`\`\` (typically a language name). */
		readonly info: string;
		/** Only on `inline`: this token's own nested flat token stream (walked the same way as the top-level one). */
		readonly children: ReadonlyArray<MarkdownItToken> | null;
		/** True on `paragraph_open`/`paragraph_close` inside a "tight" list (no blank lines between items) - the wrapping tag should be omitted for these. */
		readonly hidden: boolean;
		/** Reads an attribute set on this token (e.g. `href` on `link_open`, `src`/`alt` on `image`, `start` on `ordered_list_open`), or NULL if absent. Most are strings; `start` comes back as a number. */
		attrGet(name: string): string | number | null;
	}

	const markdownit: {
		parse(src: string, env: object): MarkdownItToken[];
	};
}

export as namespace GG;
export = GG;
